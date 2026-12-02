# Shopify ↔ The Courier Guy Automated Fulfillment Bridge

An event-driven Node.js webhook middleware that automates order fulfillment and delivery tracking updates between **Shopify** and **The Courier Guy (South Africa)** using the **17TRACK Tracking API**.

## The Problem
When fulfilling e-commerce orders through a third-party logistics (3PL) warehouse that operates on a shared, universal courier account, merchants often lack direct API or webhook access to the courier portal. Manually checking waybills and updating Shopify orders from *Unfulfilled* to *Fulfilled* and *Delivered* creates operational overhead and delays customer notifications.

## How It Works
This service leverages deterministic waybill referencing (`SH{OrderNumber}` → `TCGSH{OrderNumber}`) to bridge Shopify and The Courier Guy without requiring direct courier portal credentials:

1. **Order Creation (`POST /webhooks/orders-create`):** 
   - Listens for new Shopify orders via HMAC-SHA256 verified webhooks.
   - Maps the Shopify order reference (e.g., `SH12209`) to its predicted warehouse waybill reference (`TCGSH12209`) and persists the order state in SQLite.
   - Registers the tracking reference with the **17TRACK v2.4 API** under The Courier Guy's carrier code (`100184`).

2. **Fulfillment & Delivery Sync (`POST /webhooks/17track`):**
   - Receives real-time `TRACKING_UPDATED` webhook events from 17TRACK as the warehouse generates the waybill and the courier scans the parcel.
   - **Dispatched:** Once carrier activity is detected (`InfoReceived` / `InTransit`), authenticates via Shopify OAuth Client Credentials and executes the `fulfillmentCreateV2` GraphQL mutation—marking the order **Fulfilled**, attaching the tracking number and public tracking URL, and triggering customer shipping notifications.
   - **Delivered:** Upon receiving a `Delivered` event, executes the `fulfillmentEventCreate` GraphQL mutation to mark the shipment **Delivered** in Shopify.

## Tech Stack
- **Runtime & Framework:** Node.js, Express
- **Database:** SQLite (`better-sqlite3`) for lightweight, stateful order-to-fulfillment mapping
- **APIs & Integrations:** Shopify GraphQL Admin API (OAuth Client Credentials flow), Shopify Webhooks, 17TRACK Tracking API v2.4
- **Deployment:** Render

## Environment Variables
To run this service, configure the following environment variables:

| Variable | Description |
| :--- | :--- |
| `SHOPIFY_STORE_DOMAIN` | Your `.myshopify.com` store domain |
| `SHOPIFY_CLIENT_ID` | Custom App Client ID from Shopify Dev Dashboard |
| `SHOPIFY_CLIENT_SECRET` | Custom App Client Secret (`shpss_...`) |
| `SHOPIFY_WEBHOOK_SECRET` | Signing secret for verifying incoming Shopify webhooks |
| `SEVENTEENTRACK_API_KEY` | API Security Key (`17token`) from 17TRACK |
| `TCG_CARRIER_CODE` | Carrier identifier (`100184` for The Courier Guy (if using another courier, configure with their custom identifier) |
