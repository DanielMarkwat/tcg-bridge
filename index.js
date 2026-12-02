require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const Database = require('better-sqlite3');

const app = express();
const db = new Database('orders.db');

db.exec(`
  CREATE TABLE IF NOT EXISTS tracked_orders (
    tcg_ref TEXT PRIMARY KEY,
    shopify_order_id TEXT NOT NULL,
    order_name TEXT NOT NULL,
    status TEXT DEFAULT 'REGISTERED',
    fulfillment_id TEXT
  )
`);

// Cache Shopify token in memory (auto-refreshes every 23 hours)
let cachedToken = null;
let tokenExpiresAt = 0;

async function getShopifyAccessToken() {
  if (cachedToken && Date.now() < tokenExpiresAt) {
    return cachedToken;
  }

  const res = await fetch(`https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.SHOPIFY_CLIENT_ID,
      client_secret: process.env.SHOPIFY_CLIENT_SECRET,
    }),
  });

  const data = await res.json();
  if (!data.access_token) {
    throw new Error(`Failed to get Shopify token: ${JSON.stringify(data)}`);
  }

  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + 23 * 60 * 60 * 1000;
  return cachedToken;
}

// Helper: Shopify GraphQL API
async function shopifyGraphQL(query, variables = {}) {
  const token = await getShopifyAccessToken();
  const res = await fetch(`https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/api/2026-10/graphql.json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': token,
    },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
}

// 1. Shopify Webhook: Register TCGSH tracking number with 17TRACK on order creation
app.post('/webhooks/orders-create', express.raw({ type: 'application/json' }), async (req, res) => {
  const hmac = req.get('X-Shopify-Hmac-Sha256');
  const secret = process.env.SHOPIFY_WEBHOOK_SECRET || process.env.SHOPIFY_CLIENT_SECRET;
  const digest = crypto
    .createHmac('sha256', secret)
    .update(req.body)
    .digest('base64');

  if (hmac !== digest) return res.status(401).send('Invalid signature');

  const order = JSON.parse(req.body.toString('utf8'));
  const orderName = order.name.replace('#', ''); // e.g., "SH12164"
  const tcgRef = `TCG${orderName}`;              // e.g., "TCGSH12164"

  db.prepare(`
    INSERT OR IGNORE INTO tracked_orders (tcg_ref, shopify_order_id, order_name)
    VALUES (?, ?, ?)
  `).run(tcgRef, order.admin_graphql_api_id, orderName);

  // Register tracking number with 17TRACK v2.2 API
  const payload = [{ number: tcgRef }];
  if (process.env.TCG_CARRIER_CODE) {
    payload[0].carrier = Number(process.env.TCG_CARRIER_CODE);
  }

  await fetch('https://17track.net', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      '17token': process.env.SEVENTEENTRACK_API_KEY,
    },
    body: JSON.stringify(payload),
  });

  res.status(200).send('Registered');
});

// 2. 17TRACK Webhook: Receive status updates & sync to Shopify
app.post('/webhooks/17track', express.json(), async (req, res) => {
  const { event, data } = req.body;
  if (event !== 'TRACKING_UPDATED' || !data?.number) {
    return res.status(200).send('Ignored');
  }

  const tcgRef = data.number;
  const mainStatus = data.track_info?.latest_status?.status;
  const row = db.prepare(`SELECT * FROM tracked_orders WHERE tcg_ref = ?`).get(tcgRef);

  if (!row || !mainStatus || mainStatus === 'NotFound') {
    return res.status(200).send('No action needed');
  }

  // Step A: Waybill is active in TCG -> Mark Fulfilled in Shopify
  if (row.status === 'REGISTERED' && ['InfoReceived', 'InTransit', 'OutForDelivery', 'Delivered'].includes(mainStatus)) {
    const foData = await shopifyGraphQL(
      `query($id: ID!) { order(id: $id) { fulfillmentOrders(first: 5) { nodes { id status } } } }`,
      { id: row.shopify_order_id }
    );
    const openFo = foData?.data?.order?.fulfillmentOrders?.nodes?.find(fo => fo.status === 'OPEN');

    if (openFo) {
      const fulfillRes = await shopifyGraphQL(
        `mutation($fulfillment: FulfillmentV2Input!) {
          fulfillmentCreateV2(fulfillment: $fulfillment) {
            fulfillment { id }
          }
        }`,
        {
          fulfillment: {
            lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: openFo.id }],
            notifyCustomer: true,
            trackingInfo: {
              company: 'The Courier Guy',
              number: tcgRef,
              url: `https://thecourierguy.co.za{tcgRef}`,
            },
          },
        }
      );

      const fulfillmentId = fulfillRes?.data?.fulfillmentCreateV2?.fulfillment?.id;
      if (fulfillmentId) {
        db.prepare(`UPDATE tracked_orders SET status = 'FULFILLED', fulfillment_id = ? WHERE tcg_ref = ?`)
          .run(fulfillmentId, tcgRef);
        row.fulfillment_id = fulfillmentId;
        row.status = 'FULFILLED';
      }
    }
  }

  // Step B: Delivered -> Mark Delivered in Shopify
  if (mainStatus === 'Delivered' && row.status === 'FULFILLED' && row.fulfillment_id) {
    await shopifyGraphQL(
      `mutation($fulfillmentEvent: FulfillmentEventInput!) {
        fulfillmentEventCreate(fulfillmentEvent: $fulfillmentEvent) {
          fulfillmentEvent { id }
        }
      }`,
      {
        fulfillmentEvent: {
          fulfillmentId: row.fulfillment_id,
          status: 'DELIVERED',
          happenedAt: new Date().toISOString(),
        },
      }
    );

    db.prepare(`UPDATE tracked_orders SET status = 'DELIVERED' WHERE tcg_ref = ?`).run(tcgRef);
  }

  res.status(200).send('OK');
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`17TRACK-Shopify bridge running on port ${PORT}`));
