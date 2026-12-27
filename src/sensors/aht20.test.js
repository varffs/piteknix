import { test } from "node:test";
import assert from "node:assert/strict";
import { createAht20Sensor } from "./index.js";
import { crc8 } from "./aht20.js";

const hex = (buf) => Buffer.from(buf).toString("hex");
const frame = (bytes) => Buffer.from([...bytes, crc8(Buffer.from(bytes))]);

// status 0x18 (idle, calibrated), humidity 0x80000 = 50 %, temperature 0x60000 = 25 C
const GOOD = frame([0x18, 0x80, 0x00, 0x06, 0x00, 0x00]);

// An AHT20 on a fake bus, with the parts of i2c-bus's promisified API we use.
const makeChip = (overrides = {}) => {
  const chip = {
    calibrated: true, // bit 3 after a reset
    initWorks: true, // whether 0xBE sets it
    busyPolls: 0, // status reads that say busy after a measurement starts
    frame: GOOD,
    fail: null, // error thrown by the next bus transfer
    failOpen: null,
    failClose: null,
    writes: [],
    sleeps: [],
    opens: [],
    closes: 0,
    active: 0,
    overlapped: false,
    ...overrides,
  };
  let busy = 0;
  const transfer = async (addr) => {
    assert.equal(addr, chip.address ?? 0x38);
    if (chip.fail) {
      const err = chip.fail;
      chip.fail = null;
      throw err;
    }
  };
  chip.openBus = async (number) => {
    if (chip.failOpen) throw chip.failOpen;
    chip.opens.push(number);
    return {
      async i2cWrite(addr, length, buf) {
        await transfer(addr);
        assert.equal(length, buf.length);
        chip.writes.push(hex(buf));
        if (buf[0] === 0xbe && chip.initWorks) chip.calibrated = true;
        if (buf[0] === 0xac) {
          if (chip.active++) chip.overlapped = true;
          busy = chip.busyPolls;
        }
      },
      async i2cRead(addr, length, buf) {
        await transfer(addr);
        if (length === 1) {
          buf[0] = (busy > 0 ? 0x80 : 0) | (chip.calibrated ? 0x08 : 0);
          busy--;
        } else {
          chip.frame.copy(buf);
          chip.active--;
        }
        return { bytesRead: length, buffer: buf };
      },
      async close() {
        chip.closes++;
        if (chip.failClose) throw chip.failClose;
      },
    };
  };
  chip.sleep = async (ms) => void chip.sleeps.push(ms);
  return chip;
};

const sensorOn = (chip, options = {}) =>
  createAht20Sensor({ openBus: chip.openBus, sleep: chip.sleep, ...options });

const held = (chip) => chip.opens.length - chip.closes;

test("crc8 matches the published check value for polynomial 0x31, init 0xFF", () => {
  assert.equal(crc8(Buffer.from("123456789")), 0xf7);
});

test("aht20 converts a known frame and applies the calibration offset", async () => {
  const s = await sensorOn(makeChip(), { calibrationOffset: 1.2 });
  assert.deepEqual(await s.read(), { temperature: 26.2, humidity: 50 });
});

test("aht20 converts the ends of the range", async () => {
  const low = await sensorOn(makeChip({ frame: frame([0x18, 0, 0, 0, 0, 0]) }));
  assert.deepEqual(await low.read(), { temperature: -50, humidity: 0 });
  const high = await sensorOn(makeChip({ frame: frame([0x18, 0xff, 0xff, 0xff, 0xff, 0xff]) }));
  assert.deepEqual(await high.read(), { temperature: 150, humidity: 100 });
});

test("aht20 does not touch the bus until the first read", async () => {
  const chip = makeChip({ failOpen: Object.assign(new Error("no bus"), { code: "ENOENT" }) });
  const s = await sensorOn(chip); // a missing bus must not stop the device booting
  await assert.rejects(() => s.read(), (err) => err.code === "ENOENT");
});

test("aht20 opens and initialises once, then takes one measurement per read", async () => {
  const chip = makeChip();
  const s = await sensorOn(chip);
  await s.read();
  await s.readTemperature();
  await s.readHumidity();
  assert.deepEqual(chip.writes, ["ba", "ac3300", "ac3300", "ac3300"]);
  assert.equal(chip.opens.length, 1);
  await s.cleanup();
  assert.equal(held(chip), 0);
});

test("aht20 waits the datasheet times after reset and measure", async () => {
  const chip = makeChip();
  await (await sensorOn(chip)).read();
  assert.deepEqual(chip.sleeps, [40, 20, 80]);
});

test("aht20 sends the init command only when the sensor is uncalibrated", async () => {
  const chip = makeChip({ calibrated: false });
  await (await sensorOn(chip)).read();
  assert.deepEqual(chip.writes, ["ba", "be0800", "ac3300"]);
});

test("aht20 that will not calibrate rejects with a real Error and holds no handle", async () => {
  const chip = makeChip({ calibrated: false, initWorks: false });
  const s = await sensorOn(chip);
  await assert.rejects(() => s.read(), (err) => err instanceof Error && err.code === "ECAL");
  assert.equal(held(chip), 0);
});

test("aht20 waits while the sensor is busy", async () => {
  const chip = makeChip({ busyPolls: 3 });
  assert.equal((await (await sensorOn(chip)).read()).humidity, 50);
});

test("aht20 gives up when busy never clears, and holds no handle", async () => {
  const chip = makeChip({ busyPolls: Infinity });
  const s = await sensorOn(chip);
  await assert.rejects(() => s.read(), (err) => err.code === "ETIMEDOUT");
  assert.equal(held(chip), 0);
});

test("aht20 rejects a corrupt frame, then recovers by reopening", async () => {
  const bad = Buffer.from(GOOD);
  bad[2] ^= 1;
  const chip = makeChip({ frame: bad });
  const s = await sensorOn(chip);
  await assert.rejects(() => s.read(), (err) => err.code === "ECRC");
  assert.equal(held(chip), 0);
  chip.frame = GOOD;
  assert.equal((await s.read()).humidity, 50);
  assert.deepEqual(chip.writes, ["ba", "ac3300", "ba", "ac3300"]);
});

test("aht20 absent device keeps its error code and leaks nothing over repeated polls", async () => {
  const chip = makeChip();
  const s = await sensorOn(chip);
  for (let i = 0; i < 3; i++) {
    chip.fail = Object.assign(new Error("remote I/O error"), { code: "EREMOTEIO" });
    await assert.rejects(() => s.read(), (err) => err.code === "EREMOTEIO");
    assert.equal(held(chip), 0);
  }
});

test("aht20 close failure does not mask the read error", async (t) => {
  t.mock.method(console, "error", () => {});
  const chip = makeChip({ failClose: new Error("close failed") });
  const s = await sensorOn(chip);
  chip.fail = new Error("i2c read failed");
  await assert.rejects(() => s.read(), /i2c read failed/);
});

test("aht20 overlapping reads take turns on the sensor", async () => {
  const chip = makeChip();
  const s = await sensorOn(chip);
  await Promise.all([s.read(), s.readHumidity(), s.readTemperature()]);
  assert.equal(chip.overlapped, false);
  assert.equal(chip.opens.length, 1);
});

test("aht20 cleanup waits for a read in progress, and is safe to repeat", async () => {
  const chip = makeChip();
  const s = await sensorOn(chip);
  const reading = s.read();
  await Promise.all([s.cleanup(), s.cleanup()]);
  assert.equal((await reading).humidity, 50);
  assert.equal(held(chip), 0);
});

test("aht20 uses the configured bus and address", async () => {
  const chip = makeChip({ address: 0x39 });
  await (await sensorOn(chip, { bus: 3, address: 0x39 })).read();
  assert.deepEqual(chip.opens, [3]);
});
