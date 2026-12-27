import express from 'express';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { connectPostgres } from './db.js';
import { matrixSettings } from './routingBudget.js';

let db;
try {
  const env = process.env;
  const required = ['DATABASE_URL', 'SESSION_SECRET'];
  const missing = required.filter(name => !env[name]?.trim());
  if (missing.length) throw new Error('Set ' + missing.join(', ') + ' in the backend environment.');
  if (env.SESSION_SECRET.length < 32) throw new Error('SESSION_SECRET must contain at least 32 characters.');
  db = await connectPostgres(env);

  // Check connection and the schema fields required by the application.
  const test = await db.run(async tx => {
    await tx.rows('SELECT USER_ID, HOME_LATITUDE, HOME_LONGITUDE FROM USERS LIMIT 0');
    await tx.rows('SELECT ETA_OFFSET_SECONDS FROM TRIP_STOPS LIMIT 0');
    await tx.rows('SELECT PLAN_KEY, MATRIX_SOURCE FROM BUS_ROUTES LIMIT 0');
    await tx.rows('SELECT ALGORITHM, CREATED_AT FROM BUS_ROUTES LIMIT 0');
    await tx.rows('SELECT TRAFFIC_CHECK_COUNT, TRAFFIC_LAST_CHECK_MS, TRAFFIC_REROUTE_COUNT, TRAFFIC_LAST_REROUTE_MS, NAVIGATION_REROUTE_COUNT, NAVIGATION_LAST_REROUTE_MS FROM TRIPS LIMIT 0');
    await tx.rows('SELECT TRIP_ID, LATITUDE, LONGITUDE, ACCURACY_M, FIX_MS, RECEIVED_MS FROM FLEET_LIVE_POSITIONS LIMIT 0');
    await tx.rows('SELECT STUDENT_ID, ABSENCE_DATE FROM PARENT_ABSENCES LIMIT 0');
    await tx.rows('SELECT REQUEST_ID FROM PARENT_REQUESTS LIMIT 0');
    await tx.rows('SELECT HISTORY_ID FROM PARENT_TRIP_HISTORY LIMIT 0');
    await tx.rows('SELECT APPROACHED_AT FROM TRIP_STOPS LIMIT 0');
    await tx.rows('SELECT SID_HASH, USER_ID, SESSION_DATA, EXPIRES_AT_MS FROM APP_SESSIONS LIMIT 0');
    await tx.rows('SELECT ROUTING_USAGE_KEY FROM TRIPS LIMIT 0');
    await tx.rows('SELECT SCOPE, MATRIX_ELEMENTS, MATRIX_LIMIT, ROUTE_PRO, ROUTE_ENTERPRISE FROM ROUTING_USAGE LIMIT 0');
    return tx.rows('SELECT current_database() AS DATABASE_NAME');
  });
  console.log('PostgreSQL Database Connected:', test[0].DATABASE_NAME);

  const onRender = env.RENDER === 'true';
  const app = createApp(db, {
    secret: env.SESSION_SECRET,
    allowedOrigins: (env.FRONTEND_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173')
      .split(',').map(origin => origin.trim()).filter(Boolean),
    googleKey: env.GOOGLE_ROUTES_API_KEY?.trim(),
    matrixBudget: matrixSettings(env),
    secureCookie: env.COOKIE_SECURE === 'true' || onRender,
    trustProxy: env.TRUST_PROXY === 'true' || onRender,
  });
  app.use(express.static(fileURLToPath(new URL('../frontend/dist/', import.meta.url))));
  const port = Number(env.PORT || 3000);
  const server = app.listen(port, env.HOST || (onRender ? '0.0.0.0' : '127.0.0.1'),
    () => console.log('SmartRoute API listening on port ' + port));
  server.on('error', async error => {
    console.error(error.message);
    await db.close();
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close(() => db.close().catch(console.error)));
  }
} catch (error) {
  console.error('Startup failed:', error.code || error.name, error.message);
  if (db) await db.close().catch(() => {});
  process.exitCode = 1;
}
