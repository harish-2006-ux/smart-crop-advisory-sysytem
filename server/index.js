const express = require('express');
const path = require('path');
const { MongoClient } = require('mongodb');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017';
const DB_NAME = process.env.DB_NAME || 'agri_analytics';

const history = [];
let latest = null;
let lastSeen = null;

let mongoClient = null;
let telemetryCol = null;
let dbConnected = false;
let dbLastError = null;

function getSafeHost(uri) {
  try {
    const parsed = new URL(uri);
    return parsed.host || 'localhost:27017';
  } catch {
    return 'localhost:27017';
  }
}

async function connectMongo() {
  if (mongoClient && dbConnected) return true;
  try {
    const client = new MongoClient(MONGODB_URI, {
      serverSelectionTimeoutMS: 2000,
      connectTimeoutMS: 2000,
    });
    await client.connect();
    await client.db('admin').command({ ping: 1 });
    const db = client.db(DB_NAME);
    await db.createCollection('telemetry').catch(() => {});
    const col = db.collection('telemetry');
    await col.createIndex({ timestamp: -1 });
    mongoClient = client;
    telemetryCol = col;
    dbConnected = true;
    dbLastError = null;
    console.log(`Connected to MongoDB (${getSafeHost(MONGODB_URI)} / ${DB_NAME})`);
    return true;
  } catch (err) {
    dbConnected = false;
    telemetryCol = null;
    dbLastError = err && err.code ? String(err.code) : 'UNREACHABLE';
    if (mongoClient) {
      await mongoClient.close().catch(() => {});
      mongoClient = null;
    }
    console.warn(`MongoDB unavailable at ${getSafeHost(MONGODB_URI)} (${dbLastError}) — using in-memory fallback`);
    return false;
  }
}

app.use(express.json({ limit: '2mb' }));

function validateReading(body) {
  const values = ['soilMoisture', 'soilPH', 'temperature', 'humidity'];
  if (!values.every((key) => typeof body[key] === 'number' && Number.isFinite(body[key]))) {
    return 'Invalid sensor reading';
  }
  if (body.soilMoisture < 0 || body.soilMoisture > 100 || body.soilPH < 0 || body.soilPH > 14 || body.humidity < 0 || body.humidity > 100 || body.temperature < -40 || body.temperature > 85) {
    return 'Invalid sensor reading';
  }
  return null;
}

function stripMongoId(doc) {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return rest;
}

app.post('/api/hardware/telemetry', async (req, res) => {
  const body = req.body || {};
  const error = validateReading(body);
  if (error) return res.status(400).json({ error });
  const reading = {
    soilMoisture: Number(body.soilMoisture),
    soilPH: Number(body.soilPH),
    temperature: Number(body.temperature),
    humidity: Number(body.humidity),
    timestamp: new Date().toISOString(),
    source: 'LIVE HARDWARE',
  };
  latest = reading;
  lastSeen = Date.now();
  history.push(reading);
  if (history.length > 120) history.shift();

  if (dbConnected && telemetryCol) {
    try {
      await telemetryCol.insertOne({ ...reading });
    } catch {
      dbConnected = false;
    }
  }

  res.status(201).json({ status: 'success', reading });
});

app.get('/api/hardware/latest', async (_req, res) => {
  if (dbConnected && telemetryCol) {
    try {
      const doc = await telemetryCol.findOne({}, { sort: { timestamp: -1 } });
      if (doc) {
        const clean = stripMongoId(doc);
        return res.json({ available: true, reading: clean });
      }
    } catch {
      dbConnected = false;
    }
  }
  res.json({ available: Boolean(latest), reading: latest });
});

app.get('/api/hardware/history', async (_req, res) => {
  if (dbConnected && telemetryCol) {
    try {
      const docs = await telemetryCol.find({}, { sort: { timestamp: -1 }, limit: 60 }).toArray();
      if (docs.length) {
        return res.json({ readings: docs.reverse().map(stripMongoId) });
      }
    } catch {
      dbConnected = false;
    }
  }
  res.json({ readings: history.slice(-60) });
});

app.get('/api/hardware/status', (_req, res) => {
  const available = Boolean(lastSeen && Date.now() - lastSeen < 120000);
  res.json({ available, status: available ? 'LIVE HARDWARE' : 'Hardware unavailable', lastUpdated: latest?.timestamp || null });
});

app.get('/api/database/status', async (_req, res) => {
  const host = getSafeHost(MONGODB_URI);
  if (!dbConnected) {
    await connectMongo();
  }
  if (dbConnected && mongoClient) {
    try {
      const adminDb = mongoClient.db('admin');
      await adminDb.command({ ping: 1 });
      const buildInfo = await adminDb.command({ buildInfo: 1 }).catch(() => ({}));
      const dbList = await adminDb.command({ listDatabases: 1, nameOnly: true }).catch(() => ({ databases: [] }));
      const dbNames = Array.isArray(dbList.databases) ? dbList.databases.map((d) => d.name) : [];
      let collectionsCount = 0;
      let activeCollections = [];
      for (const name of dbNames) {
        const cols = await mongoClient.db(name).listCollections({}, { nameOnly: true }).toArray().catch(() => []);
        collectionsCount += cols.length;
        if (name === DB_NAME) {
          activeCollections = cols.map((c) => c.name);
        }
      }
      if (!activeCollections.length) {
        const cols = await mongoClient.db(DB_NAME).listCollections({}, { nameOnly: true }).toArray().catch(() => []);
        activeCollections = cols.map((c) => c.name);
      }
      const telemetryCount = telemetryCol ? await telemetryCol.countDocuments().catch(() => 0) : 0;
      return res.json({
        connected: true,
        host,
        database: DB_NAME,
        version: buildInfo.version || null,
        databasesCount: dbNames.length,
        collectionsCount,
        collections: activeCollections,
        telemetryCount,
      });
    } catch {
      dbConnected = false;
      dbLastError = 'CONNECTION_LOST';
    }
  }
  res.json({
    connected: false,
    host,
    database: DB_NAME,
    collections: [],
    storage: 'memory-fallback',
    reason: dbLastError || 'UNREACHABLE',
  });
});

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'smart-crop-advisory-system',
    database: dbConnected ? 'connected' : 'memory-fallback',
  });
});

const dist = path.join(__dirname, '..', 'frontend', 'dist');
app.use(express.static(dist));
app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));

connectMongo().finally(() => {
  app.listen(PORT, '0.0.0.0', () => console.log(`Smart Crop Advisory System listening on port ${PORT}`));
});

