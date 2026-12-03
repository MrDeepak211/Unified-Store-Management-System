import test from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "./app.js";
import { normalizeOnboardingBody } from "./routes/onboarding.js";
import { validateBranchIds } from "./routes/staff.js";
import { normalizeOnlineOrderBody } from "./routes/onlineOrders.js";
test("API health and metadata endpoints are available without authentication", async () => {
  const app = await buildApp();
  try {
    const health = await app.inject({ method: "GET", url: "/health" });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { status: "ok", service: "usms-api" });

    const metadata = await app.inject({ method: "GET", url: "/api/v1/meta" });
    assert.equal(metadata.statusCode, 200);
    assert.equal(metadata.json().apiVersion, "v1");
  } finally {
    await app.close();
  }
});

test("protected business routes reject requests without a bearer token", async () => {
  const app = await buildApp();
  try {
    const protectedRoutes = [
      { method: "GET" as const, url: "/api/v1/business/products" },
      { method: "GET" as const, url: "/api/v1/business/categories" },
      { method: "GET" as const, url: "/api/v1/business/staff" },
      { method: "POST" as const, url: "/api/v1/business/products", payload: { name: "Test" } },
      { method: "POST" as const, url: "/api/v1/business/staff/invite", payload: { email: "test@example.com", role: "cashier" } },
    ];

    for (const route of protectedRoutes) {
      const response = await app.inject(route);
      assert.equal(response.statusCode, 401, `${route.method} ${route.url} must reject unauthenticated requests`);
      assert.equal(response.json().error.code, "REQUEST_ERROR");
      assert.ok(response.json().error.requestId);
    }
  } finally {
    await app.close();
  }
});

test("shop discovery and onboarding reject requests without a bearer token", async () => {
  const app = await buildApp();
  try {
    const shops = await app.inject({ method: "GET", url: "/api/v1/me/shops" });
    assert.equal(shops.statusCode, 401);
    assert.equal(shops.json().error.code, "UNAUTHENTICATED");

    const onboarding = await app.inject({
      method: "POST",
      url: "/api/v1/onboarding/shop",
      payload: { shopName: "Example Shop", slug: "example-shop" },
    });
    assert.equal(onboarding.statusCode, 401);
    assert.equal(onboarding.json().error.code, "UNAUTHENTICATED");
  } finally {
    await app.close();
  }
});

test("protected routes reject malformed tenant identifiers before database access", async () => {
  const app = await buildApp();
  try {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/business/products",
      headers: {
        authorization: "Bearer syntactically-present-token",
        "x-usms-tenant": "not-a-uuid",
      },
    });
    assert.equal(response.statusCode, 401);
    assert.equal(response.json().error.code, "REQUEST_ERROR");
  } finally {
    await app.close();
  }
});


test("onboarding validation rejects wrong runtime types and malformed contact details", () => {
  const valid = normalizeOnboardingBody({ shopName: "Sample Shop", slug: "sample-shop" });
  assert.deepEqual(valid, {
    shopName: "Sample Shop",
    slug: "sample-shop",
    branchName: "Main Branch",
    branchCode: "MAIN",
    supportEmail: "",
    supportPhone: "",
  });

  assert.equal(normalizeOnboardingBody({ shopName: "Sample Shop", slug: "sample-shop", supportEmail: 123 }), null);
  assert.equal(normalizeOnboardingBody({ shopName: "Sample Shop", slug: "sample-shop", supportPhone: {} }), null);
  assert.equal(normalizeOnboardingBody({ shopName: "Sample Shop", slug: "sample-shop", supportEmail: "not-an-email" }), null);
  assert.equal(normalizeOnboardingBody({ shopName: "Sample\nShop", slug: "sample-shop" }), null);
  assert.equal(normalizeOnboardingBody(["Sample Shop", "sample-shop"]), null);
});

test("staff branch assignments accept only bounded, canonical UUID lists", () => {
  const branchId = "123e4567-e89b-42d3-a456-426614174000";
  assert.deepEqual(validateBranchIds([branchId, branchId]), [branchId]);
  assert.deepEqual(validateBranchIds(undefined), []);
  assert.equal(validateBranchIds(["not-a-uuid"]), null);
  assert.equal(validateBranchIds({ branchId }), null);
  assert.equal(validateBranchIds(Array.from({ length: 101 }, (_, index) =>
    `123e4567-e89b-42d3-a456-${String(index).padStart(12, "0")}`)), null);
});

test("public online checkout normalizer rejects malformed customer, address and item types", () => {
  const valid = normalizeOnlineOrderBody({
    customerName: "Aarav Kumar",
    customerPhone: "+919876543210",
    customerEmail: "aarav@example.com",
    deliveryAddress: { line1: "12 Market Road", city: "Pune", state: "Maharashtra", pincode: "411001" },
    items: [{ productId: "123e4567-e89b-42d3-a456-426614174000", quantity: 2 }],
  });
  assert.deepEqual(valid, {
    customerName: "Aarav Kumar",
    customerPhone: "+919876543210",
    customerEmail: "aarav@example.com",
    deliveryAddress: { line1: "12 Market Road", line2: null, city: "Pune", state: "Maharashtra", pincode: "411001", country: "India" },
    items: [{ productId: "123e4567-e89b-42d3-a456-426614174000", quantity: 2 }],
  });

  const base = {
    customerName: "Aarav Kumar",
    customerPhone: "+919876543210",
    deliveryAddress: { line1: "12 Market Road", city: "Pune", state: "Maharashtra", pincode: "411001" },
    items: [{ productId: "123e4567-e89b-42d3-a456-426614174000", quantity: 2 }],
  };
  assert.equal(normalizeOnlineOrderBody({ ...base, customerName: 123 }), null);
  assert.equal(normalizeOnlineOrderBody({ ...base, customerEmail: {} }), null);
  assert.equal(normalizeOnlineOrderBody({ ...base, deliveryAddress: null }), null);
  assert.equal(normalizeOnlineOrderBody({ ...base, items: [null] }), null);
  assert.equal(normalizeOnlineOrderBody({ ...base, items: [{ productId: "not-a-uuid", quantity: 1 }] }), null);
  assert.equal(normalizeOnlineOrderBody({ ...base, items: [{ productId: "123e4567-e89b-42d3-a456-426614174000", quantity: 1.5 }] }), null);
  assert.equal(normalizeOnlineOrderBody({ ...base, items: [base.items[0], base.items[0]] }), null);
});

test("public checkout and Razorpay routes reject malformed payloads before database access", async () => {
  const app = await buildApp();
  try {
    const checkout = await app.inject({
      method: "POST",
      url: "/api/v1/storefront/sample-shop/orders",
      headers: { "idempotency-key": "checkout-key-123" },
      payload: { customerName: 42 },
    });
    assert.equal(checkout.statusCode, 400);

    const startPayment = await app.inject({
      method: "POST",
      url: "/api/v1/storefront/sample-shop/orders/not-a-uuid/payment",
      payload: { trackingToken: 123 },
    });
    assert.equal(startPayment.statusCode, 400);

    const verifyPayment = await app.inject({
      method: "POST",
      url: "/api/v1/storefront/sample-shop/orders/not-a-uuid/verify-payment",
      payload: { trackingToken: {}, razorpayOrderId: 1, razorpayPaymentId: null, razorpaySignature: "bad" },
    });
    assert.equal(verifyPayment.statusCode, 400);
  } finally {
    await app.close();
  }
});
