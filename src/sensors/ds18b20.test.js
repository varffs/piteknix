import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDs18b20Sensor } from "./index.js";

const ID = "28-0301a279e8e6";

// The two lines the kernel's w1_therm module writes to w1_slave.
const slave = (temp, crc = "YES", bytes = "57 01 4b 46 7f ff 0c 10 8d") =>
  `${bytes} : crc=8d ${crc}\n${bytes}${temp === null ? "" : ` t=${temp}`}\n`;

// A temp directory laid out like /sys/bus/w1/devices.
const makeBus = async (t, devices = {}) => {
  const root = await mkdtemp(join(tmpdir(), "piteknix-w1-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(devices)) {
    await mkdir(join(root, name));
    if (content !== null) await writeFile(join(root, name, "w1_slave"), content);
  }
  return root;
};

const sensorWith = async (t, content, options = {}) =>
  createDs18b20Sensor({ id: ID, sysfsRoot: await makeBus(t, { [ID]: content }), ...options });

test("ds18b20 reads at the sensor's full resolution", async (t) => {
  const s = await sensorWith(t, slave(21437));
  assert.deepEqual(await s.read(), { temperature: 21.437 });
  assert.equal(await s.readTemperature(), 21.437);
});

test("ds18b20 applies the calibration offset", async (t) => {
  const s = await sensorWith(t, slave(21500), { calibrationOffset: -0.5 });
  assert.deepEqual(await s.read(), { temperature: 21 });
  assert.equal(await s.readTemperature(), 21);
});

test("ds18b20 reads below zero", async (t) => {
  assert.equal(await (await sensorWith(t, slave(-1062))).readTemperature(), -1.062);
});

test("ds18b20 passes a genuine 0 degrees through", async (t) => {
  assert.deepEqual(await (await sensorWith(t, slave(0))).read(), { temperature: 0 });
});

test("ds18b20 rejects a failed CRC instead of reporting a number", async (t) => {
  const s = await sensorWith(t, slave(21437, "NO"), { calibrationOffset: 1.2 });
  await assert.rejects(() => s.read(), (err) => err.code === "ECRC");
  await assert.rejects(() => s.readTemperature(), (err) => err.code === "ECRC");
  const d = await s.diagnose();
  assert.equal(d.status, "error");
  assert.equal(d.lastError.code, "ECRC");
  assert.match(d.detail, /CRC/);
});

test("ds18b20 rejects an all-zero frame, which passes its CRC as 0 degrees", async (t) => {
  const s = await sensorWith(t, slave(0, "YES", "00 00 00 00 00 00 00 00 00"));
  await assert.rejects(() => s.read(), (err) => err.code === "ECRC");
});

test("ds18b20 rejects a file with no temperature under its own code", async (t) => {
  for (const content of [slave(null), slave("abc"), ""]) {
    const s = await sensorWith(t, content);
    await assert.rejects(() => s.read(), (err) => err.code === "EPARSE" && err.message.includes(ID));
    assert.equal((await s.diagnose()).lastError.code, "EPARSE");
  }
});

test("ds18b20 absent probe rejects with the real ENOENT and diagnoses as absent", async (t) => {
  const s = await createDs18b20Sensor({ id: ID, sysfsRoot: await makeBus(t, { "28-other": slave(20000) }) });
  await assert.rejects(() => s.read(), (err) => err.code === "ENOENT");
  const d = await s.diagnose();
  assert.equal(d.status, "absent");
  assert.deepEqual(d.busDevices, ["28-other"]);
});

test("ds18b20 probe that vanishes during the read diagnoses as dropped off the bus", async (t) => {
  const d = await (await sensorWith(t, null)).diagnose();
  assert.equal(d.status, "error");
  assert.equal(d.lastError.code, "ENOENT");
  assert.match(d.detail, /dropped off bus/);
});

test("ds18b20 listSensors finds probes on any bus master and ignores other devices", async (t) => {
  const root = await makeBus(t, {
    w1_bus_master1: null,
    w1_bus_master2: null,
    "10-000800000000": null,
    "28-b": slave(1000),
    "28-a": slave(1000),
  });
  const s = await createDs18b20Sensor({ id: "28-a", sysfsRoot: root });
  assert.deepEqual((await s.listSensors()).sort(), ["28-a", "28-b"]);
});

test("ds18b20 empty bus lists nothing and diagnoses as absent", async (t) => {
  const s = await createDs18b20Sensor({ id: ID, sysfsRoot: await makeBus(t, { w1_bus_master1: null }) });
  assert.deepEqual(await s.listSensors(), []);
  assert.equal((await s.diagnose()).status, "absent");
});

test("ds18b20 missing 1-wire directory (w1 not enabled) diagnoses as a bus error", async (t) => {
  const s = await createDs18b20Sensor({ id: ID, sysfsRoot: join(await makeBus(t), "nope") });
  const d = await s.diagnose();
  assert.equal(d.status, "error");
  assert.match(d.detail, /1-wire bus error/);
  assert.equal(d.lastError.code, "ENOENT");
});

test("ds18b20 diagnose checks the raw reading for 85.0, ignoring the offset", async (t) => {
  const s = await sensorWith(t, slave(85000), { calibrationOffset: -3 });
  const { diagnose } = s; // must not depend on `this`
  assert.match((await diagnose()).detail, /85\.0/);
  assert.equal(await s.readTemperature(), 82); // read() leaves the judgement to diagnose()
});
