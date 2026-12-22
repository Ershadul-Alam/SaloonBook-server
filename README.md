# SaloonBook Server

SaloonBook Server is a REST API for a salon appointment and payment platform. It manages salon services, customer appointments, admin workflows, payments, and Stripe transactions using MongoDB for persistent data storage.

## Important Features

- User and admin authorization using stored session tokens
- Salon service creation, listing, updating, and deletion
- Appointment booking, cancellation, approval, and scheduling
- Customer appointment and payment dashboards
- Admin overview with service, user, and appointment statistics
- Pending and upcoming appointment management
- Secure Stripe Checkout for appointment payments
- Stripe webhook handling for paid appointment transactions
- Checkout rate limiting and CORS protection
- Admin transaction and payment reporting

## Technology Stack

- **Runtime:** Node.js
- **Framework:** Express 5
- **Database:** MongoDB
- **Payments:** Stripe
- **Environment variables:** dotenv
- **Cross-origin requests:** CORS
- **Security:** express-rate-limit
- **Module format:** ES Modules

## Installation Instructions

### Prerequisites

Install the following tools:

- Node.js 18 or later
- npm
- A MongoDB database
- A Stripe account
- A SaloonBook frontend running at the URL used for `BASE_URI`

### Steps

1. Clone the repository and enter the server directory:

   ```bash
   git clone <repository-url>
   cd saloonbook_server
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Create a `.env` file in the project root:

   ```env
   BASE_URI=http://localhost:3000
   MONGODB_URI=your_mongodb_connection_string
   STRIPE_SECRET_KEY=your_stripe_secret_key
   STRIPE_PUBLISHABLE_KEY=your_stripe_publishable_key
   STRIPE_WEBHOOK_SECRET=your_stripe_webhook_secret
   ```

4. Use the MongoDB database and collection names expected by the server:

   - Database: `saloonbook`
   - Collections: `services`, `user`, `appointments`, and `session`

   The `session` collection must contain a session document with `token` and `userId` fields. Users must contain a `role` field so `admin` permissions can be verified.

## How to Run the Project Locally

1. Start the API server:

   ```bash
   node index.js
   ```

   The server listens on `http://localhost:8000`.

2. Start the frontend at `http://localhost:3000`, or update `BASE_URI` to match the frontend URL.

3. For local Stripe webhook testing, install and use the Stripe CLI:

   ```bash
   stripe login
   stripe listen --forward-to localhost:8000/webhook
   ```

   Copy the webhook signing secret printed by the Stripe CLI into `STRIPE_WEBHOOK_SECRET` in `.env`, then restart the server.

4. Verify that the API is running by requesting the public services endpoint:

   ```bash
   curl http://localhost:8000/services
   ```
