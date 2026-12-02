const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const User = require('./models/User');
const Product = require('./models/Product');
const Order = require('./models/Order');

dotenv.config();

const apiUrl = process.env.TEST_API_URL || `http://localhost:${process.env.PORT || 5000}/api`;
const clientOrigin = process.env.CLIENT_URL || 'http://localhost:5173';
const testId = `${Date.now()}-${process.pid}`;
const email = `luxtra-api-test-${testId}@example.invalid`;
const password = `Test-${testId}-Password`;
const productName = `Luxtra API Test Product ${testId}`;
let userId;
let productId;

async function request(path, { method = 'GET', body, token, headers = {}, origin = clientOrigin } = {}) {
    const requestHeaders = { Origin: origin, ...headers };
    if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';
    if (token) requestHeaders.Authorization = `Bearer ${token}`;

    const response = await fetch(`${apiUrl}${path}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    let data = text;
    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        // Keep plain-text responses, such as the health check, as text.
    }

    return { response, data };
}

function expectStatus(result, expected, label) {
    assert.equal(result.response.status, expected, `${label}: expected HTTP ${expected}, got ${result.response.status}; response=${JSON.stringify(result.data)}`);
}

function pass(label) {
    console.log(`PASS ${label}`);
}

async function verify() {
    assert.ok(process.env.MONGODB_URI, 'MONGODB_URI must be set');
    assert.ok(process.env.JWT_SECRET, 'JWT_SECRET must be set');
    await mongoose.connect(process.env.MONGODB_URI);

    const health = await fetch(apiUrl.replace(/\/api\/?$/, '/'));
    assert.equal(health.status, 200);
    assert.match(await health.text(), /API is running/);
    pass('health endpoint');

    const preflight = await fetch(`${apiUrl}/auth/register`, {
        method: 'OPTIONS',
        headers: {
            Origin: clientOrigin,
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'authorization,content-type'
        }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), clientOrigin);
    assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
    assert.match(preflight.headers.get('access-control-allow-headers'), /authorization/i);
    pass('CORS preflight for allowed client origin');

    const disallowedPreflight = await fetch(`${apiUrl}/cart`, {
        method: 'OPTIONS',
        headers: {
            Origin: 'https://not-allowed.example',
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'authorization,content-type'
        }
    });
    assert.equal(disallowedPreflight.headers.get('access-control-allow-origin'), null);
    pass('CORS excludes unapproved origins');

    const products = await request('/products');
    expectStatus(products, 200, 'List products');
    assert.ok(Array.isArray(products.data));
    pass('GET /products');

    const anonymousProductCreate = await request('/products', {
        method: 'POST',
        body: {
            name: productName,
            description: 'Temporary API verification product',
            price: 19.99,
            category: 'Grocery',
            image: 'https://example.invalid/test-product.png',
            stock: 5
        }
    });
    expectStatus(anonymousProductCreate, 401, 'Anonymous product create');
    pass('POST /products rejects anonymous requests');

    const registration = await request('/auth/register', {
        method: 'POST',
        body: { name: 'API Test User', email, password, phone: '5550100100' }
    });
    expectStatus(registration, 201, 'Register');
    userId = registration.data._id;
    assert.ok(registration.data.token);
    pass('POST /auth/register');

    const duplicateRegistration = await request('/auth/register', {
        method: 'POST',
        body: { name: 'API Test User', email, password, phone: '5550100100' }
    });
    expectStatus(duplicateRegistration, 400, 'Duplicate registration');
    pass('duplicate registration rejected');

    const storedUser = await User.findById(userId);
    assert.ok(storedUser);
    assert.notEqual(storedUser.password, password);
    assert.ok(await bcrypt.compare(password, storedUser.password));
    pass('password is bcrypt-hashed and verifies');

    const claims = jwt.verify(registration.data.token, process.env.JWT_SECRET);
    assert.equal(claims.id, userId);
    pass('registration token is valid JWT');

    const login = await request('/auth/login', {
        method: 'POST',
        body: { email, password }
    });
    expectStatus(login, 200, 'Login');
    assert.equal(jwt.verify(login.data.token, process.env.JWT_SECRET).id, userId);
    pass('POST /auth/login and JWT issuance');

    const invalidLogin = await request('/auth/login', {
        method: 'POST',
        body: { email, password: 'incorrect-password' }
    });
    expectStatus(invalidLogin, 401, 'Invalid login');
    pass('invalid login rejected');

    const nonAdminProductCreate = await request('/products', {
        method: 'POST',
        token: login.data.token,
        body: {
            name: productName,
            description: 'Temporary API verification product',
            price: 19.99,
            category: 'Grocery',
            image: 'https://example.invalid/test-product.png',
            stock: 5
        }
    });
    expectStatus(nonAdminProductCreate, 403, 'Non-admin product create');
    pass('POST /products rejects non-admin users');

    await User.updateOne({ _id: userId }, { role: 'admin' });
    const createProduct = await request('/products', {
        method: 'POST',
        token: login.data.token,
        body: {
            name: productName,
            description: 'Temporary API verification product',
            price: 19.99,
            category: 'Grocery',
            image: 'https://example.invalid/test-product.png',
            stock: 5
        }
    });
    expectStatus(createProduct, 201, 'Admin create product');
    productId = createProduct.data._id;
    assert.ok(productId);
    pass('POST /products with admin JWT');

    const product = await request(`/products/${productId}`);
    expectStatus(product, 200, 'Get product by ID');
    assert.equal(product.data.name, productName);
    pass('GET /products/:id');

    const missingProduct = await request('/products/000000000000000000000000');
    expectStatus(missingProduct, 404, 'Get missing product');
    pass('missing product returns 404');

    const search = await request(`/products/search?q=${encodeURIComponent(productName)}`);
    expectStatus(search, 200, 'Search products');
    assert.ok(search.data.some((item) => item._id === productId));
    pass('GET /products/search');

    const groceries = await request('/products/grocery');
    expectStatus(groceries, 200, 'Get grocery products');
    assert.ok(groceries.data.some((item) => item._id === productId));
    pass('GET /products/grocery');

    const category = await request('/products/category/Grocery');
    expectStatus(category, 200, 'Get products by category');
    assert.ok(category.data.some((item) => item._id === productId));
    pass('GET /products/category/:category');

    const unauthenticatedCart = await request('/cart');
    expectStatus(unauthenticatedCart, 401, 'Unauthenticated cart');
    pass('protected cart rejects missing token');

    const invalidTokenCart = await request('/cart', { token: 'invalid.token.value' });
    expectStatus(invalidTokenCart, 401, 'Invalid-token cart');
    pass('protected cart rejects invalid token');

    const profile = await request('/auth/profile', {
        method: 'PUT',
        token: login.data.token,
        body: { name: 'API Test User Updated', phone: '5550100101', address: 'Test Address' }
    });
    expectStatus(profile, 200, 'Update profile');
    assert.equal(profile.data.name, 'API Test User Updated');
    assert.equal(profile.data.address, 'Test Address');
    pass('PUT /auth/profile with JWT');

    const cart = await request('/cart', { token: login.data.token });
    expectStatus(cart, 200, 'Get empty cart');
    assert.deepEqual(cart.data, []);
    pass('GET /cart with JWT');

    const addCart = await request('/cart', {
        method: 'POST',
        token: login.data.token,
        body: { productId, quantity: 2 }
    });
    expectStatus(addCart, 200, 'Add cart item');
    assert.equal(addCart.data[0].quantity, 2);
    pass('POST /cart with JWT');

    const updateCart = await request('/cart', {
        method: 'PUT',
        token: login.data.token,
        body: { productId, quantity: 3 }
    });
    expectStatus(updateCart, 200, 'Update cart item');
    assert.equal(updateCart.data[0].quantity, 3);
    pass('PUT /cart with JWT');

    const removeCartItem = await request(`/cart/${productId}`, {
        method: 'DELETE',
        token: login.data.token
    });
    expectStatus(removeCartItem, 200, 'Remove cart item');
    assert.deepEqual(removeCartItem.data, []);
    pass('DELETE /cart/:productId with JWT');

    await request('/cart', {
        method: 'POST',
        token: login.data.token,
        body: { productId, quantity: 1 }
    });
    const clearCart = await request('/cart', { method: 'DELETE', token: login.data.token });
    expectStatus(clearCart, 200, 'Clear cart');
    assert.deepEqual(clearCart.data, []);
    pass('DELETE /cart with JWT');

    const order = await request('/orders', {
        method: 'POST',
        token: login.data.token,
        body: {
            orderItems: [{ productId: 1, name: productName, price: 19.99, quantity: 1 }],
            shippingAddress: { address: '1 Test St', city: 'Test City', postalCode: '00000', country: 'Test' },
            paymentMethod: 'Test',
            totalPrice: 19.99
        }
    });
    expectStatus(order, 201, 'Create order');
    pass('POST /orders with JWT');

    const emptyOrder = await request('/orders', {
        method: 'POST',
        token: login.data.token,
        body: { orderItems: [] }
    });
    expectStatus(emptyOrder, 400, 'Create empty order');
    pass('empty order rejected');

    const userOrders = await request('/orders/mine', { token: login.data.token });
    expectStatus(userOrders, 200, 'Get user orders');
    assert.ok(userOrders.data.some((item) => item._id === order.data._id));
    pass('GET /orders/mine with JWT');

    const analytics = await request('/orders/analytics');
    expectStatus(analytics, 200, 'Order analytics');
    assert.ok(analytics.data.overall);
    assert.ok(Array.isArray(analytics.data.salesByDate));
    pass('GET /orders/analytics');

    const paymentConfig = await request('/orders/payment-config');
    expectStatus(paymentConfig, 200, 'Payment config');
    assert.ok(Object.hasOwn(paymentConfig.data, 'upiId'));
    assert.ok(Object.hasOwn(paymentConfig.data, 'mobile'));
    pass('GET /orders/payment-config');
}

verify()
    .catch((error) => {
        console.error('API verification failed:', error.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        try {
            if (userId) await Order.deleteMany({ user: userId });
            const testUser = await User.findOne({ email });
            if (testUser) await Order.deleteMany({ user: testUser._id });
            await User.deleteMany({ email });
            if (productId) await Product.findByIdAndDelete(productId);
            await Product.deleteMany({ name: productName });
        } catch (error) {
            console.error('Test data cleanup failed:', error.message);
            process.exitCode = 1;
        } finally {
            if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
        }
    });
