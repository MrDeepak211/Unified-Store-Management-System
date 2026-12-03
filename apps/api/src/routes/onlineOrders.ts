import { createHash, createHmac, randomUUID } from "node:crypto";
import { createRequestFingerprint } from "../idempotency.js";
import type { FastifyInstance } from "fastify";
import { getPool } from "../db.js";
import { notifyInventoryChanged } from "./inventoryEvents.js";

type NormalizedOnlineOrderBody = {
  customerName: string;
  customerPhone: string;
  customerEmail: string | null;
  deliveryAddress: { line1: string; line2: string | null; city: string; state: string; pincode: string; country: string };
  items: Array<{ productId: string; quantity: number }>;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STORE_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
const TRACKING_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const CONTROL_CHARACTERS = /[\\u0000-\\u001f\\u007f]/;
const EMAIL_PATTERN = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;
const PHONE_PATTERN = /^[+0-9() -]{6,20}$/;

export function normalizeOnlineOrderBody(value: unknown): NormalizedOnlineOrderBody | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const address = body.deliveryAddress;
  if (!address || typeof address !== "object" || Array.isArray(address)) return null;
  const addressRecord = address as Record<string, unknown>;

  const customerName = typeof body.customerName === "string" ? body.customerName.trim() : "";
  const customerPhone = typeof body.customerPhone === "string" ? body.customerPhone.trim() : "";
  const customerEmail = body.customerEmail === undefined || body.customerEmail === null || body.customerEmail === ""
    ? null
    : typeof body.customerEmail === "string" ? body.customerEmail.trim().toLowerCase() : undefined;
  const line1 = typeof addressRecord.line1 === "string" ? addressRecord.line1.trim() : "";
  const line2 = addressRecord.line2 === undefined || addressRecord.line2 === null || addressRecord.line2 === ""
    ? null
    : typeof addressRecord.line2 === "string" ? addressRecord.line2.trim() : undefined;
  const city = typeof addressRecord.city === "string" ? addressRecord.city.trim() : "";
  const state = typeof addressRecord.state === "string" ? addressRecord.state.trim() : "";
  const pincode = typeof addressRecord.pincode === "string" ? addressRecord.pincode.trim() : "";
  const country = addressRecord.country === undefined || addressRecord.country === null || addressRecord.country === ""
    ? "India"
    : typeof addressRecord.country === "string" ? addressRecord.country.trim() : undefined;

  if (
    customerName.length < 2 || customerName.length > 120 || CONTROL_CHARACTERS.test(customerName) ||
    !PHONE_PATTERN.test(customerPhone) ||
    customerEmail === undefined || (customerEmail !== null && (customerEmail.length > 254 || !EMAIL_PATTERN.test(customerEmail))) ||
    line1.length < 2 || line1.length > 120 || CONTROL_CHARACTERS.test(line1) ||
    line2 === undefined || (line2 !== null && (line2.length > 120 || CONTROL_CHARACTERS.test(line2))) ||
    city.length < 2 || city.length > 80 || CONTROL_CHARACTERS.test(city) ||
    state.length < 2 || state.length > 80 || CONTROL_CHARACTERS.test(state) ||
    !/^\\d{6}$/.test(pincode) ||
    country === undefined || country.length < 2 || country.length > 56 || CONTROL_CHARACTERS.test(country) ||
    !Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50
  ) return null;

  const items: Array<{ productId: string; quantity: number }> = [];
  for (const value of body.items) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const item = value as Record<string, unknown>;
    if (typeof item.productId !== "string" || !UUID_PATTERN.test(item.productId) ||
        !Number.isSafeInteger(item.quantity) || (item.quantity as number) < 1 || (item.quantity as number) > 100) return null;
    items.push({ productId: item.productId, quantity: item.quantity as number });
  }
  if (new Set(items.map((item) => item.productId)).size !== items.length) return null;

  return {
    customerName, customerPhone, customerEmail,
    deliveryAddress: { line1, line2, city, state, pincode, country },
    items,
  };
}

function cents(value: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) throw new Error("Invalid price in product catalogue.");
  return BigInt(match[1]) * 100n + BigInt((match[2] ?? "").padEnd(2, "0") || "0");
}
function taxPoints(value: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) throw new Error("Invalid tax rate in product catalogue.");
  return BigInt(match[1]) * 100n + BigInt((match[2] ?? "").padEnd(2, "0") || "0");
}
function money(value: bigint): string {
  return `${value / 100n}.${(value % 100n).toString().padStart(2, "0")}`;
}

export async function registerOnlineOrderRoutes(app: FastifyInstance) {
  app.post<{ Params: { slug: string }; Body: OnlineOrderBody }>("/api/v1/storefront/:slug/orders", async (request, reply) => {
    const key = request.headers["idempotency-key"];
    const body = request.body ?? {};
    if (typeof key !== "string" || key.length < 8 || key.length > 128) {
      return reply.code(400).send({ error: { code: "IDEMPOTENCY_KEY_REQUIRED", message: "Checkout requires a unique Idempotency-Key header." } });
    }
    if (!body.customerName?.trim() || !body.customerPhone?.trim() || !body.deliveryAddress?.line1?.trim() || !body.deliveryAddress?.city?.trim() || !body.deliveryAddress?.state?.trim() || !/^\d{6}$/.test(body.deliveryAddress?.pincode ?? "") || (body.customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.customerEmail)) || !Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
      return reply.code(400).send({ error: { code: "VALIDATION_ERROR", message: "Customer name, phone, delivery address, six-digit PIN code and at least one item are required." } });
    }
    const ids = body.items.map((item) => item.productId);
    if (new Set(ids).size !== ids.length || body.items.some((item) => !item.productId || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 100)) {
      return reply.code(400).send({ error: { code: "VALIDATION_ERROR", message: "Use unique products with whole-number quantities from 1 to 100." } });
    }

    const requestHash = createRequestFingerprint({ customerName: body.customerName.trim(), customerPhone: body.customerPhone.trim(), customerEmail: body.customerEmail?.trim() || null, deliveryAddress: { line1: body.deliveryAddress.line1.trim(), line2: body.deliveryAddress.line2?.trim() || null, city: body.deliveryAddress.city.trim(), state: body.deliveryAddress.state.trim(), pincode: body.deliveryAddress.pincode, country: body.deliveryAddress.country?.trim() || "India" }, items: [...body.items].sort((a, b) => a.productId.localeCompare(b.productId)) });
    const trackingSecret = process.env.ORDER_TRACKING_SECRET;
    if (!trackingSecret || trackingSecret.length < 32) {
      return reply.code(503).send({ error: { code: "CHECKOUT_NOT_CONFIGURED", message: "Online checkout is not configured yet." } });
    }
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      const tenantResult = await client.query(
        "SELECT id FROM tenants WHERE slug = $1 AND status = 'active' LIMIT 1",
        [slug],
      );
      const tenantId = tenantResult.rows[0]?.id as string | undefined;
      if (!tenantId) {
        await client.query("ROLLBACK");
        return reply.code(404).send({ error: { code: "STORE_NOT_FOUND", message: "This store is unavailable." } });
      }
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const settings = await client.query("SELECT 1 FROM storefront_settings WHERE tenant_id = $1 AND is_published = true", [tenantId]);
      if (!settings.rowCount) {
        await client.query("ROLLBACK");
        return reply.code(404).send({ error: { code: "STORE_NOT_PUBLISHED", message: "This online store is not accepting orders." } });
      }
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [tenantId, key]);
      const prior = await client.query(
        `SELECT id, order_number AS "orderNumber", status, grand_total::text AS "grandTotal", request_hash AS "requestHash"
         FROM sales_orders WHERE tenant_id = $1 AND idempotency_key = $2 LIMIT 1`,
        [tenantId, key],
      );
      if (prior.rowCount) {
        if (prior.rows[0].requestHash !== requestHash) { await client.query("ROLLBACK"); return reply.code(409).send({ error: { code: "IDEMPOTENCY_KEY_REUSED", message: "This Idempotency-Key was already used with a different checkout. Start a new checkout." } }); }
        const trackingToken = createHmac("sha256", trackingSecret).update(`${tenantId}:${key}`).digest("base64url");
        await client.query("COMMIT");
        return reply.code(200).send({ order: prior.rows[0], trackingToken, replayed: true });
      }
      const branch = await client.query(
        "SELECT id FROM branches WHERE tenant_id = $1 ORDER BY is_default DESC, created_at ASC LIMIT 1",
        [tenantId],
      );
      if (!branch.rowCount) {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: { code: "STORE_NOT_READY", message: "This store has no active branch." } });
      }
      const branchId = branch.rows[0].id as string;
      const orderId = randomUUID();
      const orderNumber = `WEB-${randomUUID().slice(0, 8).toUpperCase()}`;
      const trackingToken = createHmac("sha256", trackingSecret).update(`${tenantId}:${key}`).digest("base64url");
      const trackingHash = createHash("sha256").update(trackingToken).digest("hex");
      await client.query(
        `INSERT INTO sales_orders
          (id, tenant_id, branch_id, channel, status, payment_status, order_number, customer_name, customer_phone, customer_email, shipping_address,
           subtotal, tax_total, grand_total, payment_method, idempotency_key, reservation_expires_at, public_tracking_token_hash, request_hash)
         VALUES ($1, $2, $3, 'online', 'pending', 'pending', $4, $5, $6, $7, $8::jsonb, 0, 0, 0, 'online', $9, now() + interval '15 minutes', $10, $11)`,
        [orderId, tenantId, branchId, orderNumber, body.customerName.trim(), body.customerPhone.trim(), body.customerEmail?.trim() || null, JSON.stringify({ ...body.deliveryAddress, country: body.deliveryAddress.country || "India" }), key, trackingHash, requestHash],
      );

      let subtotal = 0n;
      let taxTotal = 0n;
      for (const item of body.items) {
        const productResult = await client.query(
          "SELECT id, name, sku, hsn_code, unit_of_measure, price::text, tax_rate::text FROM products WHERE tenant_id = $1 AND id = $2 AND is_active = true",
          [tenantId, item.productId],
        );
        const product = productResult.rows[0];
        if (!product) throw Object.assign(new Error("A product in your cart is no longer available."), { statusCode: 404 });
        const reserved = await client.query(
          `UPDATE inventory_balances
           SET reserved = reserved + $4, updated_at = now()
           WHERE tenant_id = $1 AND branch_id = $2 AND product_id = $3 AND on_hand - reserved >= $4
           RETURNING on_hand, reserved`,
          [tenantId, branchId, item.productId, item.quantity],
        );
        if (!reserved.rowCount) throw Object.assign(new Error("One or more items no longer have enough stock."), { statusCode: 409 });

        const lineCents = cents(product.price) * BigInt(item.quantity);
        const lineTax = (lineCents * taxPoints(product.tax_rate) + 5000n) / 10000n;
        subtotal += lineCents;
        taxTotal += lineTax;
        await client.query(
          `INSERT INTO sales_order_items (tenant_id, order_id, product_id, quantity, unit_price, tax_rate, line_total, product_name_snapshot, sku_snapshot, hsn_code_snapshot, unit_of_measure_snapshot)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [tenantId, orderId, item.productId, item.quantity, product.price, product.tax_rate, money(lineCents), product.name, product.sku, product.hsn_code, product.unit_of_measure],
        );
        await client.query(
          `INSERT INTO inventory_movements
           (tenant_id, branch_id, product_id, movement_type, quantity_delta, reference_type, reference_id, idempotency_key)
           VALUES ($1, $2, $3, 'reservation', $4, 'sales_order', $5, $6)`,
          [tenantId, branchId, item.productId, item.quantity, orderId, `${key}:reserve:${item.productId}`],
        );
      }
      await notifyInventoryChanged(client, { tenantId, branchId, productIds: body.items.map((item) => item.productId) });
      const grandTotal = subtotal + taxTotal;
      const order = await client.query(
        `UPDATE sales_orders SET subtotal = $2, tax_total = $3, grand_total = $4
         WHERE tenant_id = $1 AND id = $5
         RETURNING id, order_number AS "orderNumber", status, payment_status AS "paymentStatus",
                   subtotal::text, tax_total::text AS "taxTotal", grand_total::text AS "grandTotal",
                   reservation_expires_at AS "reservationExpiresAt"`,
        [tenantId, money(subtotal), money(taxTotal), money(grandTotal), orderId],
      );
      await client.query("COMMIT");
      return reply.code(201).send({
        order: order.rows[0],
        trackingToken,
        checkout: { status: "awaiting_payment", message: "Stock is reserved for 15 minutes. Complete payment before the reservation expires." },
      });
    } catch (error) {
      await client.query("ROLLBACK");
      const statusCode = typeof error === "object" && error && "statusCode" in error ? Number(error.statusCode) : 500;
      if (statusCode === 404 || statusCode === 409) {
        return reply.code(statusCode).send({ error: { code: statusCode === 404 ? "PRODUCT_UNAVAILABLE" : "INSUFFICIENT_STOCK", message: error instanceof Error ? error.message : "Checkout failed." } });
      }
      throw error;
    } finally {
      client.release();
    }
  });

  app.get<{ Params: { slug: string; orderId: string }; Querystring: { token?: string } }>("/api/v1/storefront/:slug/orders/:orderId", async (request, reply) => {
    const token = request.query.token;
    const slug = request.params.slug.toLowerCase();
    if (typeof token !== "string" || !TRACKING_TOKEN_PATTERN.test(token) ||
        !STORE_SLUG_PATTERN.test(slug) || !UUID_PATTERN.test(request.params.orderId)) {
      return reply.code(400).send({ error: { code: "TRACKING_TOKEN_REQUIRED", message: "A valid order tracking token is required." } });
    }
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      const tenantResult = await client.query(
        "SELECT id FROM tenants WHERE slug = $1 AND status = 'active' LIMIT 1",
        [request.params.slug.toLowerCase()],
      );
      const tenantId = tenantResult.rows[0]?.id as string | undefined;
      if (!tenantId) {
        await client.query("ROLLBACK");
        return reply.code(404).send({ error: { code: "ORDER_NOT_FOUND", message: "Order not found." } });
      }
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const orderResult = await client.query(
        `SELECT id, order_number AS "orderNumber", status, payment_status AS "paymentStatus",
                grand_total::text AS "grandTotal", created_at AS "createdAt",
                customer_email AS "customerEmail", shipping_address AS "deliveryAddress",
                reservation_expires_at AS "reservationExpiresAt"
         FROM sales_orders
         WHERE tenant_id = $1 AND id = $2 AND public_tracking_token_hash = $3
         LIMIT 1`,
        [tenantId, request.params.orderId, tokenHash],
      );
      if (!orderResult.rowCount) {
        await client.query("ROLLBACK");
        return reply.code(404).send({ error: { code: "ORDER_NOT_FOUND", message: "Order not found." } });
      }
      const items = await client.query(
        `SELECT COALESCE(i.product_name_snapshot, p.name) AS name,
                COALESCE(i.sku_snapshot, p.sku) AS sku,
                i.quantity, i.unit_price::text AS "unitPrice",
                i.line_total::text AS "lineTotal",
                i.hsn_code_snapshot AS "hsnCode",
                i.unit_of_measure_snapshot AS "unitOfMeasure"
         FROM sales_order_items i
         JOIN products p ON p.tenant_id = i.tenant_id AND p.id = i.product_id
         WHERE i.tenant_id = $1 AND i.order_id = $2`,
        [tenantId, request.params.orderId],
      );
      await client.query("COMMIT");
      return { order: orderResult.rows[0], items: items.rows };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });

}
