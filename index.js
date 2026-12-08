require('dotenv').config();
const crypto = require('crypto');
const express = require('express');

const app = express();

// Health check route
app.get('/', (req, res) => {
  res.status(200).send('TCG-Shopify Bridge is awake and running!');
});

// Cache Shopify token in memory (auto-refreshes every 23 hours)
let cachedToken = null;
let tokenExpiresAt = 0;

async function getShopifyAccessToken() {
  if (cachedToken && Date.now() < tokenExpiresAt) {
    return cachedToken;
  }

  const res = await fetch(`https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/oauth/access_token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'Mozilla/5.0 (compatible; TCGShopifyBridge/1.0)',
    },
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
      'User-Agent': 'Mozilla/5.0 (compatible; TCGShopifyBridge/1.0)',
      'X-Shopify-Access-Token': token,
    },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
}

// 1. Shopify Webhook: Register TCGSH tracking number with 17TRACK on order creation
app.post('/webhooks/orders-create', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const hmac = req.get('X-Shopify-Hmac-Sha256');
    const secret = process.env.SHOPIFY_WEBHOOK_SECRET || process.env.SHOPIFY_CLIENT_SECRET;
    const digest = crypto
      .createHmac('sha256', secret)
      .update(req.body)
      .digest('base64');

    if (hmac !== digest) {
      console.error('Webhook signature mismatch');
      return res.status(401).send('Invalid signature');
    }

    const order = JSON.parse(req.body.toString('utf8'));
    const orderName = String(order.name || order.order_number || 'TEST').replace('#', '');
    const tcgRef = `TCG${orderName}`;

    console.log(`Received order ${orderName} -> registering ${tcgRef}`);

    const payload = [{ number: tcgRef }];
    if (process.env.TCG_CARRIER_CODE) {
      payload[0].carrier = Number(process.env.TCG_CARRIER_CODE);
    }

    const trackRes = await fetch('https://api.17track.net/track/v2.4/register', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0 (compatible; TCGShopifyBridge/1.0)',
        '17token': process.env.SEVENTEENTRACK_API_KEY,
      },
      body: JSON.stringify(payload),
    });

    const rawText = await trackRes.text();
    console.log('17TRACK status:', trackRes.status, 'response:', rawText);

    res.status(200).send('Registered');
  } catch (err) {
    console.error('Error in /webhooks/orders-create:', err);
    res.status(500).send('Server error');
  }
});

// 2. 17TRACK Webhook: Receive status updates & sync directly to Shopify (Stateless)
app.post('/webhooks/17track', express.json(), async (req, res) => {
  try {
    console.log('17TRACK webhook received:', JSON.stringify(req.body));
    const { event, data } = req.body;
    if (event !== 'TRACKING_UPDATED' || !data?.number) {
      return res.status(200).send('Ignored');
    }

    const tcgRef = String(data.number).trim();
    const mainStatus = data.track_info?.latest_status?.status;

    if (!tcgRef.startsWith('TCGSH') || !mainStatus || mainStatus === 'NotFound') {
      return res.status(200).send('No action needed');
    }

    // Convert TCGSH12253 -> #SH12253
    const shopifyOrderName = `#${tcgRef.replace(/^TCG/, '')}`;

    // Look up the order directly in Shopify (no SQLite DB needed)
    const orderQuery = await shopifyGraphQL(
      `query($query: String!) {
        orders(first: 1, query: $query) {
          nodes {
            id
            name
            displayFulfillmentStatus
            fulfillmentOrders(first: 5) {
              nodes { id status }
            }
            fulfillments(first: 5) {
              id
              status
            }
          }
        }
      }`,
      { query: `name:${shopifyOrderName}` }
    );

    const shopifyOrder = orderQuery?.data?.orders?.nodes?.[0];
    if (!shopifyOrder) {
      console.log(`Shopify order not found for ${shopifyOrderName}`);
      return res.status(200).send(`Order ${shopifyOrderName} not found`);
    }

    let fulfillmentId = shopifyOrder.fulfillments?.[0]?.id || null;

    // Step A: Waybill is active in TCG -> Mark Fulfilled in Shopify
    if (!fulfillmentId && ['InfoReceived', 'InTransit', 'OutForDelivery', 'Delivered'].includes(mainStatus)) {
      const openFo = shopifyOrder.fulfillmentOrders?.nodes?.find(fo => fo.status === 'OPEN');

      if (openFo) {
        const fulfillRes = await shopifyGraphQL(
          `mutation($fulfillment: FulfillmentInput!) {
            fulfillmentCreate(fulfillment: $fulfillment) {
              fulfillment { id }
              userErrors { field message }
            }
          }`,
          {
            fulfillment: {
              lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: openFo.id }],
              notifyCustomer: true,
              trackingInfo: {
                company: 'The Courier Guy',
                number: tcgRef,
                url: 'https://thecourierguy.co.za' + '/tracking/?ref=' + tcgRef,
              },
            },
          }
        );

        console.log('Shopify fulfill response:', JSON.stringify(fulfillRes));
        fulfillmentId = fulfillRes?.data?.fulfillmentCreate?.fulfillment?.id || null;
      }
    }

    // Step B: Delivered -> Mark Delivered in Shopify
    if (mainStatus === 'Delivered' && fulfillmentId) {
      const delivRes = await shopifyGraphQL(
        `mutation($fulfillmentEvent: FulfillmentEventInput!) {
          fulfillmentEventCreate(fulfillmentEvent: $fulfillmentEvent) {
            fulfillmentEvent { id }
            userErrors { field message }
          }
        }`,
        {
          fulfillmentEvent: {
            fulfillmentId,
            status: 'DELIVERED',
            happenedAt: new Date().toISOString(),
          },
        }
      );

      console.log('Shopify delivered response:', JSON.stringify(delivRes));
    }

    res.status(200).send(`Processed ${shopifyOrderName} (${mainStatus})`);
  } catch (err) {
    console.error('Error in /webhooks/17track:', err);
    res.status(500).send('Server error');
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`17TRACK-Shopify bridge running on port ${PORT}`));
