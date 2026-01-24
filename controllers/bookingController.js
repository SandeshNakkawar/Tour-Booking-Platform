
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const Tour = require('../models/tourModel');
const User = require('../models/userModel');
const Booking = require('../models/bookingModel');
const catchAsync = require('../utils/catchAsync');
const factory = require('./handlerFactory');

exports.getCheckoutSession = catchAsync(async (req, res, next) => {
  // 1) Get the currently booked tour
  const tour = await Tour.findById(req.params.tourId);
  // console.log(tour);

  // 2) Check for recent pending/processing checkout sessions (within last 5 minutes)
  // This prevents rapid duplicate checkout attempts, but allows new bookings after time passes
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
  const recentBooking = await Booking.findOne({
    tour: req.params.tourId,
    user: req.user.id,
    createdAt: { $gte: fiveMinutesAgo }
  });

  if (recentBooking) {
    return res.status(409).json({
      status: 'error',
      message: 'You have a recent booking for this tour. Please wait a few minutes or check your bookings.',
      code: 'RECENT_BOOKING',
      bookingId: recentBooking._id
    });
  }

  // 3) Generate idempotency key to prevent duplicate Stripe sessions
  // Using timestamp-based key ensures rapid duplicate requests return the same session,
  // but allows new bookings after a short time
  const timestamp = Math.floor(Date.now() / (5 * 60 * 1000)); // 5-minute window
  const idempotencyKey = `checkout_${req.user.id}_${req.params.tourId}_${timestamp}`;

  // 4) Create checkout session (Stripe latest API using price_data)
  // Using idempotency key ensures duplicate requests return the same session
  const session = await stripe.checkout.sessions.create({
    payment_method_types: ['card'],
    mode: 'payment',
    success_url: `${req.protocol}://${req.get('host')}/my-bookings?alert=booking&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${req.protocol}://${req.get('host')}/tour/${tour.slug}`,
    customer_email: req.user.email,
    client_reference_id: req.params.tourId,
    line_items: [
      {
        price_data: {
          currency: 'usd',
          product_data: {
            name: `${tour.name} Tour`,
            description: tour.summary,
            images: [
              `${req.protocol}://${req.get('host')}/img/tours/${tour.imageCover}`
            ]
          },
          unit_amount: tour.price * 100
        },
        quantity: 1
      }
    ]
  }, {
    idempotencyKey: idempotencyKey
  });

  // 5) Create session as response
  res.status(200).json({
    status: 'success',
    session
  });
});

// Redis for webhook event deduplication (with in-memory fallback)
const redisClient = require('../utils/redisClient');

// In-memory fallback store (used if Redis is unavailable)
const processedWebhookEvents = new Set();

const createBookingCheckout = async session => {
  const webhookKey = `webhook:session:${session.id}`;
  const expirySeconds = 24 * 60 * 60; // 24 hours

  // Check Redis first (or in-memory fallback)
  let isProcessed = false;
  
  if (redisClient.isRedisAvailable()) {
    // Use Redis for distributed deduplication
    const exists = await redisClient.exists(webhookKey);
    if (exists) {
      console.log('Webhook already processed (Redis):', session.id);
      return;
    }
  } else {
    // Fallback to in-memory Set
    if (processedWebhookEvents.has(session.id)) {
      console.log('Webhook already processed (in-memory):', session.id);
      return;
    }
  }

  // Check if booking already exists for this session
  const existingBooking = await Booking.findOne({ sessionId: session.id });
  if (existingBooking) {
    console.log('Booking already exists for session:', session.id);
    // Mark as processed in Redis or memory
    if (redisClient.isRedisAvailable()) {
      await redisClient.setWithExpiry(webhookKey, { processed: true, timestamp: new Date() }, expirySeconds);
    } else {
      processedWebhookEvents.add(session.id);
    }
    return;
  }

  const tour = session.client_reference_id;
  const user = (await User.findOne({ email: session.customer_email })).id;
  
  // Note: We allow multiple bookings of the same tour by the same user
  // The idempotency protection is handled by checking sessionId above

  // For Stripe Checkout (mode: 'payment'), use amount_total (in cents)
  const price = (session.amount_total || 0) / 100;
  
  try {
    await Booking.create({ tour, user, price, sessionId: session.id });
    
    // Mark as processed in Redis or memory
    if (redisClient.isRedisAvailable()) {
      await redisClient.setWithExpiry(webhookKey, { processed: true, timestamp: new Date() }, expirySeconds);
    } else {
      processedWebhookEvents.add(session.id);
    }
    
    console.log('Booking created successfully for session:', session.id);
  } catch (error) {
    // Handle unique constraint violations (only sessionId is unique now)
    if (error.code === 11000) {
      console.log('Duplicate session prevented by database constraint (sessionId):', error.message);
      // Mark as processed even on constraint violation
      if (redisClient.isRedisAvailable()) {
        await redisClient.setWithExpiry(webhookKey, { processed: true, timestamp: new Date() }, expirySeconds);
      } else {
        processedWebhookEvents.add(session.id);
      }
    } else {
      throw error;
    }
  }
};

exports.webhookCheckout = (req, res, next) => {
  const signature = req.headers['stripe-signature'];

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    return res.status(400).send(`Webhook error: ${err.message}`);
  }

  if (event.type === 'checkout.session.completed')
    createBookingCheckout(event.data.object);

  res.status(200).json({ received: true });
};

// Generate Stripe Billing Portal session for the logged-in user
exports.getBillingPortal = catchAsync(async (req, res, next) => {
  // Find or create Stripe customer by email
  const customers = await stripe.customers.list({ email: req.user.email, limit: 1 });
  let customer = customers.data && customers.data.length ? customers.data[0] : null;
  if (!customer) {
    customer = await stripe.customers.create({
      email: req.user.email,
      name: req.user.name
    });
  }

  try {
    const params = {
      customer: customer.id,
      return_url: `${req.protocol}://${req.get('host')}/billing`
    };
    if (process.env.STRIPE_BILLING_PORTAL_CONFIGURATION) {
      params.configuration = process.env.STRIPE_BILLING_PORTAL_CONFIGURATION;
    }
    const session = await stripe.billingPortal.sessions.create(params);
    return res.redirect(303, session.url);
  } catch (err) {
    // Provide a friendly message when the default configuration is missing
    const msg = 'Stripe Billing Portal is not configured in test mode. In your Stripe Dashboard, go to Settings → Billing → Customer portal (Test mode) and save a default configuration, or set STRIPE_BILLING_PORTAL_CONFIGURATION.';
    return next(new (require('../utils/appError'))(msg, 400));
  }
});

exports.createBooking = factory.createOne(Booking);
exports.getBooking = factory.getOne(Booking);
exports.getAllBookings = factory.getAll(Booking);
exports.updateBooking = factory.updateOne(Booking);
exports.deleteBooking = factory.deleteOne(Booking);
