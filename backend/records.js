export function expect(condition, message, status = 400) {
  if (!condition) throw Object.assign(new Error(message), { status });
}

export function identifier(value) {
  expect(typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)), 'Invalid record ID.');
  const id = Number(value);
  expect(Number.isSafeInteger(id) && id > 0, 'Invalid record ID.');
  return id;
}

export function text(value, label, max) {
  expect(typeof value === 'string' && value.trim() && value.trim().length <= max,
    label + ' is required and must be at most ' + max + ' characters.');
  return value.trim();
}

export async function first(db, sql, binds) {
  return (await db.rows(sql, binds))[0];
}

export async function schools(db) {
  return (await db.rows('SELECT SCHOOL_ID, NAME FROM SCHOOLS ORDER BY SCHOOL_ID'))
    .map(row => ({ id: String(row.SCHOOL_ID), name: row.NAME }));
}

export async function parents(db) {
  const rows = await db.rows(`SELECT u.USER_ID, u.NAME, u.EMAIL,
    COALESCE((SELECT MIN(p.PHONE_NUMBER) FROM USER_PHONES p WHERE p.USER_ID = u.USER_ID AND p.IS_PRIMARY = 1), (SELECT MIN(p.PHONE_NUMBER) FROM USER_PHONES p WHERE p.USER_ID = u.USER_ID)) AS PHONE
    FROM USERS u WHERE u.USER_ROLE = 'parent' AND u.IS_ACTIVE = 1 ORDER BY u.NAME`);
  const links = await db.rows(`SELECT g.USER_ID, s.STUDENT_ID, s.NAME FROM STUDENT_GUARDIANS g
    JOIN STUDENTS s ON s.STUDENT_ID = g.STUDENT_ID WHERE s.IS_ACTIVE = 1 ORDER BY s.NAME`);
  return rows.map(row => ({ id: String(row.USER_ID), name: row.NAME, email: row.EMAIL, phone: row.PHONE ?? '',
    children: links.filter(link => link.USER_ID === row.USER_ID).map(link => link.NAME).join(', ') }));
}

export async function buses(db, filter = null) {
  const rows = await db.rows(`SELECT b.*, s.NAME AS SCHOOL_NAME, s.LATITUDE, s.LONGITUDE
    FROM BUSES b JOIN SCHOOLS s ON s.SCHOOL_ID = b.SCHOOL_ID
    WHERE b.IS_ACTIVE = 1 AND (:id::integer IS NULL OR b.BUS_ID = :id) ORDER BY b.BUS_ID`, { id: filter });
  return rows.map(row => ({
    id: String(row.BUS_ID), plate: row.PLATE_NUMBER, cap: row.CAPACITY ?? 30,
    driverId: row.DRIVER_ID, schoolId: row.SCHOOL_ID,
    start: row.SCHOOL_NAME, school: { n: row.SCHOOL_NAME, lat: row.LATITUDE, lng: row.LONGITUDE },
  }));
}

export async function students(db) {
  const rows = await db.rows(`SELECT s.STUDENT_ID, s.NAME, s.BUS_ID, l.ADDRESS, l.LABEL, l.LATITUDE, l.LONGITUDE
    FROM STUDENTS s LEFT JOIN STUDENT_LOCATIONS l ON l.LOCATION_ID = (
      SELECT MIN(x.LOCATION_ID) FROM STUDENT_LOCATIONS x WHERE x.STUDENT_ID = s.STUDENT_ID AND x.IS_DEFAULT = 1)
    WHERE s.IS_ACTIVE = 1 ORDER BY s.STUDENT_ID`);
  const links = await db.rows(`SELECT g.STUDENT_ID, u.USER_ID, u.NAME FROM STUDENT_GUARDIANS g JOIN USERS u ON u.USER_ID = g.USER_ID
    WHERE u.IS_ACTIVE = 1 AND u.USER_ROLE = 'parent' ORDER BY u.USER_ID`);
  return rows.map(row => {
    const guardians = links.filter(link => link.STUDENT_ID === row.STUDENT_ID);
    return { id: String(row.STUDENT_ID), name: row.NAME, bus: row.BUS_ID == null ? '' : String(row.BUS_ID),
      area: row.ADDRESS ?? row.LABEL ?? '', lat: row.LATITUDE, lng: row.LONGITUDE,
      parent: guardians.map(link => link.NAME).join(', '), parentId: guardians[0] ? String(guardians[0].USER_ID) : '',
      parentIds: guardians.map(link => String(link.USER_ID)) };
  });
}

export async function drivers(db) {
  const rows = await db.rows(`SELECT u.USER_ID, u.NAME, u.EMAIL, u.HOME_LATITUDE, u.HOME_LONGITUDE,
    COALESCE((SELECT MIN(p.PHONE_NUMBER) FROM USER_PHONES p WHERE p.USER_ID = u.USER_ID AND p.IS_PRIMARY = 1), (SELECT MIN(p.PHONE_NUMBER) FROM USER_PHONES p WHERE p.USER_ID = u.USER_ID)) AS PHONE,
    (SELECT MIN(b.BUS_ID) FROM BUSES b WHERE b.DRIVER_ID = u.USER_ID AND b.IS_ACTIVE = 1) AS BUS_ID
    FROM USERS u WHERE u.USER_ROLE = 'driver' AND u.IS_ACTIVE = 1 ORDER BY u.USER_ID`);
  return rows.map(row => ({ id: String(row.USER_ID), name: row.NAME, email: row.EMAIL, phone: row.PHONE ?? '',
    home: Number.isFinite(row.HOME_LATITUDE) && Number.isFinite(row.HOME_LONGITUDE)
      ? { n: 'Driver home', lat: row.HOME_LATITUDE, lng: row.HOME_LONGITUDE } : null,
    bus: row.BUS_ID == null ? '' : String(row.BUS_ID) }));
}

export async function saveStudent(db, id, body) {
  const name = text(body.name, 'Student name', 100);
  const area = text(body.area, 'Pickup location', 250);
  const busId = identifier(body.bus);
  await first(db, 'SELECT BUS_ID FROM BUSES WHERE BUS_ID = :busId FOR UPDATE', { busId });
  const bus = (await buses(db, busId))[0];
  const parentIds = [...new Set((Array.isArray(body.parentIds) ? body.parentIds : [body.parentId]).map(identifier))];
  expect(parentIds.length > 0 && parentIds.length <= 10, 'Select one or more parent accounts.');
  expect(bus, 'Choose an active bus.');
  for (const parent of parentIds) expect(await first(db, "SELECT USER_ID FROM USERS WHERE USER_ID = :parent AND USER_ROLE = 'parent' AND IS_ACTIVE = 1 FOR UPDATE", { parent }), 'Choose an active parent.');
  const { lat, lng } = body;
  expect(Number.isFinite(lat) && lat >= 29 && lat <= 33.5 && Number.isFinite(lng) && lng >= 34.8 && lng <= 39.4, 'Enter valid pickup coordinates in Jordan.');
  if (id) {
    const previous = await first(db, 'SELECT STUDENT_ID, BUS_ID FROM STUDENTS WHERE STUDENT_ID = :id AND IS_ACTIVE = 1 FOR UPDATE', { id });
    expect(previous, 'Student not found.', 404);
    const location = await first(db, 'SELECT LATITUDE, LONGITUDE FROM STUDENT_LOCATIONS WHERE STUDENT_ID = :id AND IS_DEFAULT = 1', { id });
    if (Number(previous.BUS_ID) !== busId || !location || Math.abs(Number(location.LATITUDE) - lat) > 0.0000005 || Math.abs(Number(location.LONGITUDE) - lng) > 0.0000005) await noOpenStudentTrip(db, id);
  }
  const values = { name, bus: Number(bus.id), school: bus.schoolId };
  if (id) {
    const result = await db.execute(`UPDATE STUDENTS SET NAME = :name, BUS_ID = :bus, SCHOOL_ID = :school
      WHERE STUDENT_ID = :id AND IS_ACTIVE = 1`, { ...values, id });
    expect(result.rowsAffected, 'Student not found.', 404);
  } else {
    id = await db.insert('INSERT INTO STUDENTS (NAME, BUS_ID, SCHOOL_ID) VALUES (:name, :bus, :school)', values, 'STUDENT_ID');
  }
  const location = { id, area, lat, lng };
  const updated = await db.execute(`UPDATE STUDENT_LOCATIONS SET ADDRESS = :area, LATITUDE = :lat, LONGITUDE = :lng
    WHERE STUDENT_ID = :id AND IS_DEFAULT = 1`, location);
  if (!updated.rowsAffected) await db.execute(`INSERT INTO STUDENT_LOCATIONS
    (STUDENT_ID, LABEL, ADDRESS, LATITUDE, LONGITUDE, IS_DEFAULT) VALUES (:id, 'Pickup', :area, :lat, :lng, 1)`, location);
  // Explicit selections replace the active guardian links, including removed accounts.
  const existing = await db.rows('SELECT USER_ID FROM STUDENT_GUARDIANS WHERE STUDENT_ID = :id', { id });
  for (const link of existing) if (!parentIds.includes(Number(link.USER_ID))) {
    await db.execute('DELETE FROM STUDENT_GUARDIANS WHERE STUDENT_ID = :id AND USER_ID = :parent', { id, parent: link.USER_ID });
  }
  for (const parent of parentIds) if (!existing.some(link => Number(link.USER_ID) === parent)) {
    await db.execute('INSERT INTO STUDENT_GUARDIANS (STUDENT_ID, USER_ID) VALUES (:id, :parent)', { id, parent });
  }
}

export async function addBus(db, body) {
  const plate = text(body.plate, 'Plate', 20);
  const school = identifier(body.schoolId);
  const cap = Number(body.cap);
  expect(Number.isInteger(cap) && cap >= 1 && cap <= 999, 'Capacity must be between 1 and 999.');
  expect((await schools(db)).some(record => record.id === String(school)), 'School not found.', 404);
  await db.execute('INSERT INTO BUSES (PLATE_NUMBER, SCHOOL_ID, CAPACITY) VALUES (:plate, :school, :cap)',
    { plate, school, cap });
}

async function noOpenStudentTrip(db, id) {
  const row = await first(db, `SELECT t.TRIP_ID FROM TRIPS t JOIN TRIP_STOPS x ON x.TRIP_ID = t.TRIP_ID
    WHERE x.STUDENT_ID = :id AND t.STATUS IN ('PLANNED','IN_PROGRESS') FETCH FIRST 1 ROW ONLY`, { id });
  expect(!row, 'Student belongs to a planned or active trip. Cancel the plan or finish the trip first.', 409);
}

async function noOpenBusTrip(db, id) {
  expect(!await first(db, "SELECT TRIP_ID FROM TRIPS WHERE BUS_ID = :id AND STATUS IN ('PLANNED','IN_PROGRESS') FETCH FIRST 1 ROW ONLY", { id }),
    'Bus has a planned or active trip. Cancel the plan or finish the trip first.', 409);
}

async function noOpenDriverTrip(db, id) {
  expect(!await first(db, "SELECT TRIP_ID FROM TRIPS WHERE DRIVER_ID = :id AND STATUS IN ('PLANNED','IN_PROGRESS') FETCH FIRST 1 ROW ONLY", { id }),
    'Driver has a planned or active trip. Cancel the plan or finish the trip first.', 409);
}

export async function removeStudent(db, id) {
  expect(await first(db, 'SELECT STUDENT_ID FROM STUDENTS WHERE STUDENT_ID = :id AND IS_ACTIVE = 1 FOR UPDATE', { id }), 'Student not found.', 404);
  await noOpenStudentTrip(db, id);
  await db.execute('UPDATE STUDENTS SET IS_ACTIVE = 0 WHERE STUDENT_ID = :id', { id });
}

export async function updateBus(db, id, body) {
  const current = await first(db, 'SELECT * FROM BUSES WHERE BUS_ID = :id AND IS_ACTIVE = 1 FOR UPDATE', { id });
  expect(current, 'Bus not found.', 404);
  const plate = text(body.plate, 'Plate', 20);
  const school = identifier(body.schoolId);
  const cap = Number(body.cap);
  expect(Number.isInteger(cap) && cap >= 1 && cap <= 999, 'Capacity must be between 1 and 999.');
  expect((await schools(db)).some(record => record.id === String(school)), 'School not found.', 404);
  if (Number(current.SCHOOL_ID) !== school || Number(current.CAPACITY) !== cap) await noOpenBusTrip(db, id);
  if (Number(current.SCHOOL_ID) !== school) {
    expect(!await first(db, 'SELECT STUDENT_ID FROM STUDENTS WHERE BUS_ID = :id AND IS_ACTIVE = 1 FETCH FIRST 1 ROW ONLY', { id }),
      'Reassign students before changing the bus school.', 409);
  }
  await db.execute('UPDATE BUSES SET PLATE_NUMBER = :plate, SCHOOL_ID = :school, CAPACITY = :cap WHERE BUS_ID = :id', { plate, school, cap, id });
}

export async function removeBus(db, id) {
  expect(await first(db, 'SELECT BUS_ID FROM BUSES WHERE BUS_ID = :id AND IS_ACTIVE = 1 FOR UPDATE', { id }), 'Bus not found.', 404);
  await noOpenBusTrip(db, id);
  expect(!await first(db, 'SELECT STUDENT_ID FROM STUDENTS WHERE BUS_ID = :id AND IS_ACTIVE = 1 FETCH FIRST 1 ROW ONLY', { id }),
    'Reassign or remove active students on this bus before deleting it.', 409);
  await db.execute('UPDATE BUSES SET IS_ACTIVE = 0, DRIVER_ID = NULL WHERE BUS_ID = :id', { id });
}

// Called with a server-generated bcrypt hash. Blank password on edit preserves it.
export async function saveAccount(db, role, id, body, hash) {
  expect(role === 'driver' || role === 'parent', 'Invalid account role.');
  const name = text(body.name, 'Name', 100);
  const email = text(body.email, 'Email', 150).toLowerCase();
  const phone = text(body.phone, 'Phone', 20);
  expect(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), 'Enter a valid email address.');
  expect(/^\+?[0-9 ()-]+$/.test(phone) && phone.replace(/\D/g, '').length >= 7, 'Enter a valid phone number.');
  if (id) {
    expect(await first(db, 'SELECT USER_ID FROM USERS WHERE USER_ID = :id AND USER_ROLE = :role AND IS_ACTIVE = 1 FOR UPDATE', { id, role }), 'Account not found.', 404);
    await db.execute('UPDATE USERS SET NAME = :name, EMAIL = :email WHERE USER_ID = :id', { id, name, email });
    if (hash) await db.execute('UPDATE USERS SET PASSWORD_HASH = :hash WHERE USER_ID = :id', { id, hash });
  } else {
    expect(hash, 'An initial password is required.');
    id = await db.insert('INSERT INTO USERS (NAME, EMAIL, PASSWORD_HASH, USER_ROLE) VALUES (:name, :email, :hash, :role)',
      { name, email, hash, role }, 'USER_ID');
  }
  const changed = await db.execute('UPDATE USER_PHONES SET PHONE_NUMBER = :phone WHERE USER_ID = :id AND IS_PRIMARY = 1', { phone, id });
  if (!changed.rowsAffected) await db.execute('INSERT INTO USER_PHONES (USER_ID, PHONE_NUMBER, IS_PRIMARY) VALUES (:id, :phone, 1)', { id, phone });
  if (role === 'driver') {
    const nextBus = body.bus == null || body.bus === '' ? null : identifier(body.bus);
    const assigned = await db.rows('SELECT BUS_ID FROM BUSES WHERE DRIVER_ID = :id AND IS_ACTIVE = 1 ORDER BY BUS_ID FOR UPDATE', { id });
    const previous = assigned.map(row => Number(row.BUS_ID));
    const stays = previous.length === (nextBus == null ? 0 : 1) && (nextBus == null || previous[0] === nextBus);
    if (!stays) {
      await noOpenDriverTrip(db, id);
      for (const old of previous) await noOpenBusTrip(db, old);
      if (nextBus != null) {
        const target = await first(db, 'SELECT DRIVER_ID FROM BUSES WHERE BUS_ID = :bus AND IS_ACTIVE = 1 FOR UPDATE', { bus: nextBus });
        expect(target && (target.DRIVER_ID == null || Number(target.DRIVER_ID) === id), 'Choose an unassigned active bus.', 409);
        await noOpenBusTrip(db, nextBus);
      }
      await db.execute('UPDATE BUSES SET DRIVER_ID = NULL WHERE DRIVER_ID = :id AND IS_ACTIVE = 1', { id });
      if (nextBus != null) await db.execute('UPDATE BUSES SET DRIVER_ID = :id WHERE BUS_ID = :bus', { id, bus: nextBus });
    }
  }
  return id;
}

export async function removeAccount(db, role, id) {
  expect(role === 'driver' || role === 'parent', 'Invalid account role.');
  expect(await first(db, 'SELECT USER_ID FROM USERS WHERE USER_ID = :id AND USER_ROLE = :role AND IS_ACTIVE = 1 FOR UPDATE', { id, role }), 'Account not found.', 404);
  if (role === 'driver') {
    await noOpenDriverTrip(db, id);
    const assigned = await db.rows('SELECT BUS_ID FROM BUSES WHERE DRIVER_ID = :id AND IS_ACTIVE = 1 FOR UPDATE', { id });
    for (const bus of assigned) await noOpenBusTrip(db, bus.BUS_ID);
    await db.execute('UPDATE BUSES SET DRIVER_ID = NULL WHERE DRIVER_ID = :id AND IS_ACTIVE = 1', { id });
  } else {
    expect(!await first(db, `SELECT g.STUDENT_ID FROM STUDENT_GUARDIANS g JOIN STUDENTS s ON s.STUDENT_ID = g.STUDENT_ID
      WHERE g.USER_ID = :id AND s.IS_ACTIVE = 1 FETCH FIRST 1 ROW ONLY`, { id }),
      'Remove or replace this parent in linked active student records before deleting the account.', 409);
  }
  await db.execute('UPDATE USERS SET IS_ACTIVE = 0 WHERE USER_ID = :id', { id });
}
