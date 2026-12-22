import express from 'express';
import cors from "cors";
import { rateLimit } from 'express-rate-limit';
import { MongoClient, ObjectId } from 'mongodb';
import Stripe from 'stripe';
import 'dotenv/config';

const app = express();
const port = 8000;
app.use((req, res, next) => {
    if (req.path === '/webhook') {
        return next();
    }
    return express.json()(req, res, next);
});
app.use(cors({
    origin: process.env.BASE_URI,
    credentials: true
}));


const client = new MongoClient(process.env.MONGODB_URI);
let servicesCollection;
let userCollection;
let appointmentCollection;
let sessions;

async function startServer() {
    try {
        // 1. Connect to MongoDB first
        await client.connect();
        console.log("You successfully connected to MongoDB!");

        const db = client.db("saloonbook");
        servicesCollection = db.collection("services");
        userCollection = db.collection("user");
        appointmentCollection = db.collection("appointments");
        sessions = db.collection("session");

        app.listen(port, () => {
            console.log(`Example app listening on port ${port}`);
        });
    } catch (err) {
        console.error("Failed to connect to MongoDB:", err);
        process.exit(1); 
    }
}

const verifyToken = async(req, res, next) =>{
    const authHeader = req.headers.authorization;
    if(!authHeader){
        res.status(401).send({ message : 'Unauthorized' });
        return;
    } 
    const token = authHeader.split(' ')[1];
    if(!token){
        res.status(401).send({ message : 'Unauthorized' });
        return;
    } 

    const query = {token};
    const session = await sessions.findOne(query);
    if(!session){
        res.status(401).send({ message : 'Unauthorized' });
        return;
    }

    const userID = session.userId;
    const userQuery = { _id: new ObjectId(userID) };
    const user = await userCollection.findOne(userQuery);
    if(!user){
        res.status(401).send({ message : 'Unauthorized' });
        return;
    }

    req.user = user;
    next();
}

const verifyAdmin = async (req, res, next) => {
    try {
        const user = await userCollection.findOne({ _id: req.user._id });
        if (!user || user.role !== 'admin') {
            return res.status(403).send({ message: 'Forbidden' });
        }

        return next();
    } catch (error) {
        console.error('Failed to verify admin role:', error);
        return res.status(500).send({ message: 'Failed to verify authorization.' });
    }
}

const checkoutRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => req.user._id.toString(),
    handler: (_req, res) => {
        return res.status(429).json({ error: 'Too many checkout attempts. Please try again later.' });
    }
});

app.post('/services', verifyToken, verifyAdmin, async (req, res) => {
    const service = req.body;

    if (!service || typeof service !== 'object' || Array.isArray(service)) {
        return res.status(400).json({ message: 'A service object is required.' });
    }

    try {
        const result = await servicesCollection.insertOne(service);
        return res.status(201).json({
            ...service,
            _id: result.insertedId
        });
    } catch (err) {
        console.error('Failed to create service:', err);
        return res.status(500).json({ message: 'Failed to create service.' });
    }
});

app.post('/appointments', verifyToken, async (req, res) => {
    const appointmentData = req.body;

    if (
        !appointmentData ||
        typeof appointmentData !== 'object' ||
        Array.isArray(appointmentData)
    ) {
        return res.status(400).json({ message: 'An appointment object is required.' });
    }

    if (
        typeof appointmentData.serviceId !== 'string' ||
        !ObjectId.isValid(appointmentData.serviceId) ||
        typeof appointmentData.appointmentDate !== 'string' ||
        appointmentData.appointmentDate.trim().length === 0 ||
        typeof appointmentData.appointmentTime !== 'string' ||
        appointmentData.appointmentTime.trim().length === 0
    ) {
        return res.status(400).json({
            message: 'A valid serviceId, appointmentDate, and appointmentTime are required.'
        });
    }

    const appointment = {
        ...appointmentData,
        clientId: req.user._id.toString(),
        paymentStatus: 'unpaid',
        stripeSessionId: null,
        stripePaymentIntentId: null,
        transactionID: null,
        paidAt: null
    };

    try {
        const service = await servicesCollection.findOne({
            _id: new ObjectId(appointment.serviceId)
        });

        if (!service) {
            return res.status(404).json({ message: 'Service not found.' });
        }

        if (service.status !== 'active') {
            return res.status(409).json({ message: 'The selected service is inactive.' });
        }

        const conflictingAppointment = await appointmentCollection.findOne({
            appointmentDate: appointment.appointmentDate,
            appointmentTime: appointment.appointmentTime
        });

        if (conflictingAppointment) {
            return res.status(409).json({
                message: 'An appointment already exists for the selected date and time.'
            });
        }

        const result = await appointmentCollection.insertOne(appointment);
        return res.status(201).json({
            ...appointment,
            _id: result.insertedId
        });
    } catch (err) {
        console.error('Failed to create appointment:', err);
        return res.status(500).json({ message: 'Failed to create appointment.' });
    }
});

app.post('/create-checkout-session', verifyToken, checkoutRateLimit, async (req, res) => {
    const { appointmentId } = req.body ?? {};

    if (typeof appointmentId !== 'string' || appointmentId.trim().length === 0) {
        return res.status(400).json({ error: 'appointmentId is required' });
    }

    if (!ObjectId.isValid(appointmentId)) {
        return res.status(400).json({ error: 'A valid appointmentId is required' });
    }

    const frontendUrl = process.env.BASE_URI;
    if (!process.env.STRIPE_SECRET_KEY || !frontendUrl) {
        console.error('Stripe checkout requires STRIPE_SECRET_KEY and BASE_URI.');
        return res.status(500).json({ error: 'Checkout is not configured' });
    }

    try {
        const userId = req.user._id;
        const appointment = await appointmentCollection.findOne({
            _id: new ObjectId(appointmentId),
            clientId: { $in: [userId.toString(), userId] }
        });

        if (!appointment) {
            return res.status(404).json({ error: 'Appointment not found' });
        }

        if (typeof appointment.serviceId !== 'string' || !ObjectId.isValid(appointment.serviceId)) {
            return res.status(400).json({ error: 'Appointment has an invalid serviceId' });
        }

        const service = await servicesCollection.findOne({
            _id: new ObjectId(appointment.serviceId)
        });

        if (!service) {
            return res.status(404).json({ error: 'Service not found' });
        }

        const amount = Number(service.price);
        const unitAmount = Math.round(amount * 100);
        if (!Number.isFinite(amount) || amount <= 0 || !Number.isSafeInteger(unitAmount)) {
            return res.status(400).json({ error: 'Service has an invalid price' });
        }

        const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
        const session = await stripe.checkout.sessions.create({
            mode: 'payment',
            line_items: [
                {
                    price_data: {
                        currency: 'usd',
                        product_data: {
                            name: service.serviceName,
                            description: `Appointment on ${appointment.appointmentDate} at ${appointment.appointmentTime}`
                        },
                        unit_amount: unitAmount
                    },
                    quantity: 1
                }
            ],
            metadata: {
                appointmentId: appointment._id.toString()
            },
            success_url: `${frontendUrl}/payment-success?appointmentId=${encodeURIComponent(appointmentId)}`,
            cancel_url: `${frontendUrl}/payment-cancel?appointmentId=${encodeURIComponent(appointmentId)}`
        });

        return res.json({ url: session.url });
    } catch (error) {
        console.error('Stripe error:', error);
        return res.status(500).json({ error: 'Failed to create checkout session' });
    }
});

app.post('/webhook', express.raw({ type: 'application/json', limit: '100kb' }), async (req, res) => {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!process.env.STRIPE_SECRET_KEY || !webhookSecret) {
        console.error(
            'Webhook is not configured: missing STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET'
        );
        return res.status(500).send('Webhook is not configured');
    }

    let event;
    try {
        const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
        event = stripe.webhooks.constructEvent(
            req.body,
            req.headers['stripe-signature'],
            webhookSecret
        );
    } catch (err) {
        console.error('Webhook signature verification failed:', err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    try {
        if (
            event.type === 'checkout.session.completed' ||
            event.type === 'checkout.session.async_payment_succeeded'
        ) {
            const session = event.data.object;

            if (session.payment_status === 'paid') {
                const appointmentId = session.metadata?.appointmentId;

                if (
                    typeof appointmentId !== 'string' ||
                    !/^[a-fA-F0-9]{24}$/.test(appointmentId)
                ) {
                    console.error('Webhook missing or invalid appointmentId:', appointmentId);
                    return res.status(200).json({ received: true });
                }

                const paymentIntentId =
                    typeof session.payment_intent === 'string'
                        ? session.payment_intent
                        : null;
                const result = await appointmentCollection.updateOne(
                    {
                        _id: new ObjectId(appointmentId),
                        paymentStatus: { $ne: 'paid' }
                    },
                    {
                        $set: {
                            paymentStatus: 'paid',
                            stripeSessionId: session.id,
                            stripePaymentIntentId: paymentIntentId,
                            transactionID: paymentIntentId,
                            paidAt: new Date()
                        }
                    }
                );

                console.log(
                    `Appointment ${appointmentId} updated: matched=${result.matchedCount}, modified=${result.modifiedCount}`
                );
            }
        }

        return res.status(200).json({ received: true });
    } catch (error) {
        console.error('Webhook database update failed:', error);
        return res.status(500).json({ error: 'Database update failed' });
    }
});

app.get('/services', async (req, res) => {
    try {
        const filter = { status: 'active' };
        if (req.query.category !== undefined) {
            filter.category = req.query.category;
        }
        const services = await servicesCollection.find(filter).toArray();
        return res.status(200).json(services);
    } catch (err) {
        console.error('Failed to fetch services:', err);
        return res.status(500).json({ message: 'Failed to fetch services.' });
    }
});

app.get('/getAllServices', verifyToken, verifyAdmin, async (_req, res) => {
    try {
        const services = await servicesCollection.find({}).toArray();
        return res.status(200).json(services);
    } catch (err) {
        console.error('Failed to fetch all services:', err);
        return res.status(500).json({ message: 'Failed to fetch all services.' });
    }
});

app.get('/adminOverview', verifyToken, verifyAdmin, async (_req, res) => {
    try {
        const [
            totalActiveServices,
            totalUsers,
            totalPendingAppointments,
            totalUpcomingAppointments
        ] = await Promise.all([
            servicesCollection.countDocuments({ status: 'active' }),
            userCollection.countDocuments({}),
            appointmentCollection.countDocuments({ appointmentState: 'pending' }),
            appointmentCollection.countDocuments({ appointmentState: 'approved' })
        ]);

        return res.status(200).json({
            totalActiveServices,
            totalUsers,
            totalPendingAppointments,
            totalUpcomingAppointments
        });
    } catch (err) {
        console.error('Failed to fetch admin overview:', err);
        return res.status(500).json({ message: 'Failed to fetch admin overview.' });
    }
});

app.get('/appointments', verifyToken, async (req, res) => {
    try {
        const userId = req.user._id;
        const appointments = await appointmentCollection.find({
            $or: [
                { clientId: userId.toString() },
                { clientId: userId }
            ]
        }).toArray();
        return res.status(200).json(appointments);
    } catch (err) {
        console.error('Failed to fetch appointments:', err);
        return res.status(500).json({ message: 'Failed to fetch appointments.' });
    }
});

app.get('/userOverview', verifyToken, async (req, res) => {
    try {
        const userId = req.user._id;
        const clientAppointmentsFilter = {
            $or: [
                { clientId: userId.toString() },
                { clientId: userId }
            ]
        };
        const [
            upcomingAppointments,
            pendingPayments,
            pendingAppointments
        ] = await Promise.all([
            appointmentCollection.countDocuments({
                ...clientAppointmentsFilter,
                paymentStatus: 'paid'
            }),
            appointmentCollection.countDocuments({
                ...clientAppointmentsFilter,
                paymentStatus: 'unpaid'
            }),
            appointmentCollection.countDocuments({
                ...clientAppointmentsFilter,
                appointmentState: 'pending'
            })
        ]);

        return res.status(200).json({
            upcomingAppointments,
            pendingPayments,
            pendingAppointments
        });
    } catch (err) {
        console.error('Failed to fetch user overview:', err);
        return res.status(500).json({ message: 'Failed to fetch user overview.' });
    }
});

app.get('/transactions', verifyToken, verifyAdmin, async (req, res) => {
    try {
        const paidAppointments = await appointmentCollection
            .find({ paymentStatus: 'paid' })
            .toArray();
        const serviceIds = [
            ...new Set(
                paidAppointments
                    .map((appointment) => appointment.serviceId)
                    .filter((id) => typeof id === 'string' && ObjectId.isValid(id))
            )
        ].map((id) => new ObjectId(id));
        const services = await servicesCollection
            .find({ _id: { $in: serviceIds } })
            .toArray();
        const servicesById = new Map(
            services.map((service) => [service._id.toString(), service])
        );

        const transactions = paidAppointments.map((appointment) => {
            const service = ObjectId.isValid(appointment.serviceId)
                ? servicesById.get(appointment.serviceId)
                : undefined;
            const price = Number(service?.price);

            return {
                customerInformation: {
                    name: appointment.userName ?? null,
                    email: appointment.email ?? null
                },
                relatedService: service?.serviceName ?? null,
                appointmentDate: appointment.appointmentDate ?? null,
                paymentAmount: Number.isFinite(price) ? price : null,
                currency: 'usd',
                stripeSessionId: appointment.stripeSessionId ?? null,
                paymentStatus: appointment.paymentStatus,
                transactionDate: appointment.paidAt ?? null
            };
        });

        return res.status(200).json(transactions);
    } catch (err) {
        console.error('Failed to fetch transactions:', err);
        return res.status(500).json({ message: 'Failed to fetch transactions.' });
    }
});

const loadPendingAppointments = async (req, res, next) => {
    try {
        res.locals.pendingAppointments = await appointmentCollection
            .find({ appointmentState: 'pending' })
            .toArray();
        return next();
    } catch (err) {
        console.error('Failed to fetch pending appointments:', err);
        return res.status(500).json({ message: 'Failed to fetch pending appointments.' });
    }
};

app.get('/pendingAppointments', verifyToken, verifyAdmin, loadPendingAppointments, (req, res) => {
    return res.status(200).json(res.locals.pendingAppointments);
});

function isFutureAppointment(appointment, now) {
    if (
        typeof appointment.appointmentDate !== 'string' ||
        typeof appointment.appointmentTime !== 'string'
    ) {
        return false;
    }

    const dateParts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(appointment.appointmentDate);
    const timeParts = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(appointment.appointmentTime);

    if (!dateParts || !timeParts) {
        return false;
    }

    const year = Number(dateParts[1]);
    const month = Number(dateParts[2]);
    const day = Number(dateParts[3]);
    const hour = Number(timeParts[1]);
    const minute = Number(timeParts[2]);
    const appointmentDateTime = new Date(`${appointment.appointmentDate}T${appointment.appointmentTime}:00`);

    return (
        appointmentDateTime > now &&
        appointmentDateTime.getFullYear() === year &&
        appointmentDateTime.getMonth() === month - 1 &&
        appointmentDateTime.getDate() === day &&
        appointmentDateTime.getHours() === hour &&
        appointmentDateTime.getMinutes() === minute
    );
}

const loadApprovedAppointments = async (req, res, next) => {
    try {
        const approvedAppointments = await appointmentCollection
            .find({ appointmentState: 'approved' })
            .toArray();
        const now = new Date();
        res.locals.approvedAppointments = approvedAppointments.filter(
            (appointment) => isFutureAppointment(appointment, now)
        );
        return next();
    } catch (err) {
        console.error('Failed to fetch approved appointments:', err);
        return res.status(500).json({ message: 'Failed to fetch approved appointments.' });
    }
};

app.get('/upcomingAppointments', verifyToken,verifyAdmin, loadApprovedAppointments, (req, res) => {
    return res.status(200).json(res.locals.approvedAppointments);
});

app.get('/user', verifyToken, verifyAdmin, async (req, res) => {
    try {
        const users = await userCollection.find({}).toArray();
        return res.status(200).json(users);
    } catch (err) {
        console.error('Failed to fetch users:', err);
        return res.status(500).json({ message: 'Failed to fetch users.' });
    }
});

app.patch('/user/:id', verifyToken, verifyAdmin, async (req, res) => {
    const { id } = req.params;
    const updates = req.body;

    if (!ObjectId.isValid(id)) {
        return res.status(400).json({ message: 'A valid user ID is required.' });
    }

    if (
        !updates ||
        typeof updates !== 'object' ||
        Array.isArray(updates) ||
        Object.keys(updates).length !== 1 ||
        !Object.hasOwn(updates, 'role') ||
        typeof updates.role !== 'string' ||
        updates.role.trim().length === 0
    ) {
        return res.status(400).json({ message: 'Provide a non-empty role to update.' });
    }

    try {
        const result = await userCollection.updateOne(
            { _id: new ObjectId(id) },
            { $set: { role: updates.role } }
        );

        if (result.matchedCount === 0) {
            return res.status(404).json({ message: 'User not found.' });
        }

        const user = await userCollection.findOne({ _id: new ObjectId(id) });
        return res.status(200).json(user);
    } catch (err) {
        console.error('Failed to update user:', err);
        return res.status(500).json({ message: 'Failed to update user.' });
    }
});

app.patch('/services/:id', verifyToken, verifyAdmin, async (req, res) => {
    const { id } = req.params;
    const updates = req.body;

    if (!ObjectId.isValid(id)) {
        return res.status(400).json({ message: 'A valid service ID is required.' });
    }

    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        return res.status(400).json({ message: 'A service object is required.' });
    }

    if (Object.keys(updates).length === 0 || Object.hasOwn(updates, '_id')) {
        return res.status(400).json({ message: 'Provide fields to update without changing _id.' });
    }

    try {
        const result = await servicesCollection.updateOne(
            { _id: new ObjectId(id) },
            { $set: updates }
        );

        if (result.matchedCount === 0) {
            return res.status(404).json({ message: 'Service not found.' });
        }

        const service = await servicesCollection.findOne({ _id: new ObjectId(id) });
        return res.status(200).json(service);
    } catch (err) {
        console.error('Failed to update service:', err);
        return res.status(500).json({ message: 'Failed to update service.' });
    }
});

app.patch('/appointments/:id', verifyToken, verifyAdmin, async (req, res) => {
    const { id } = req.params;
    const updates = req.body;

    if (!ObjectId.isValid(id)) {
        return res.status(400).json({ message: 'A valid appointment ID is required.' });
    }

    if (
        !updates ||
        typeof updates !== 'object' ||
        Array.isArray(updates) ||
        Object.keys(updates).length !== 1 ||
        !Object.hasOwn(updates, 'appointmentState') ||
        typeof updates.appointmentState !== 'string' ||
        updates.appointmentState.trim().length === 0
    ) {
        return res.status(400).json({ message: 'Provide a non-empty appointmentState to update.' });
    }

    try {
        const result = await appointmentCollection.updateOne(
            { _id: new ObjectId(id) },
            { $set: { appointmentState: updates.appointmentState } }
        );

        if (result.matchedCount === 0) {
            return res.status(404).json({ message: 'Appointment not found.' });
        }

        const appointment = await appointmentCollection.findOne({ _id: new ObjectId(id) });
        return res.status(200).json(appointment);
    } catch (err) {
        console.error('Failed to update appointment:', err);
        return res.status(500).json({ message: 'Failed to update appointment.' });
    }
});

app.delete('/services/:id', verifyToken, verifyAdmin, async (req, res) => {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
        return res.status(400).json({ message: 'A valid service ID is required.' });
    }

    try {
        const result = await servicesCollection.deleteOne({ _id: new ObjectId(id) });

        if (result.deletedCount === 0) {
            return res.status(404).json({ message: 'Service not found.' });
        }

        return res.status(200).json({ message: 'Service deleted successfully.' });
    } catch (err) {
        console.error('Failed to delete service:', err);
        return res.status(500).json({ message: 'Failed to delete service.' });
    }
});

app.delete('/appointments/:id', verifyToken, async (req, res) => {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
        return res.status(400).json({ message: 'A valid appointment ID is required.' });
    }

    try {
        const appointmentId = new ObjectId(id);
        const appointment = await appointmentCollection.findOne({ _id: appointmentId });

        if (!appointment) {
            return res.status(404).json({ message: 'Appointment not found.' });
        }

        if (appointment.clientId?.toString() !== req.user._id.toString()) {
            return res.status(403).json({ message: 'You are not authorized to delete this appointment.' });
        }

        const result = await appointmentCollection.deleteOne({
            _id: appointmentId,
            clientId: appointment.clientId
        });

        if (result.deletedCount === 0) {
            return res.status(404).json({ message: 'Appointment not found.' });
        }

        return res.status(200).json({ message: 'Appointment deleted successfully.' });
    } catch (err) {
        console.error('Failed to delete appointment:', err);
        return res.status(500).json({ message: 'Failed to delete appointment.' });
    }
});

startServer();