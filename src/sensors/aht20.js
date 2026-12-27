import { setTimeout as delay } from "node:timers/promises";
import { cjsDefault } from "../utils/cjs.js";

// Commands and timings: ASAIR AHT20 datasheet v1.1, sections 5.3 to 5.5.
const ADDRESS = 0x38;
const CMD_RESET = [0xba];
const CMD_INIT = [0xbe, 0x08, 0x00];
const CMD_MEASURE = [0xac, 0x33, 0x00];

const STATUS_BUSY = 0x80;
const STATUS_CALIBRATED = 0x08;

const POWER_ON_MS = 40;
const RESET_MS = 20;
const INIT_MS = 10;
const MEASURE_MS = 80;
const POLL_MS = 10;
const MAX_POLLS = 50; // 500 ms on top of the normal wait

const failure = (code, message) => Object.assign(new Error(message), { code });
const round2 = (value) => Math.round(value * 100) / 100;

/** CRC-8, polynomial 0x31, initial value 0xFF. */
export const crc8 = (bytes) => {
  let crc = 0xff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x80 ? (crc << 1) ^ 0x31 : crc << 1) & 0xff;
    }
  }
  return crc;
};

const openI2cBus = async (number) => cjsDefault(await import("i2c-bus")).openPromisified(number);

/**
 * AHT20 I2C temperature/humidity sensor.
 *
 * The bus is opened on the first read, not here: a dead bus must show up as a
 * failed read, not crash-loop an unattended device at boot. The handle is then
 * held until cleanup(). Any error closes it, and the next read reopens the bus
 * and resets the sensor.
 *
 * `openBus` and `sleep` let tests run against a fake bus without waiting.
 */
export const createAht20Sensor = async ({
  calibrationOffset = 0,
  bus: busNumber = 1,
  address = ADDRESS,
  openBus = openI2cBus,
  sleep = delay,
} = {}) => {
  let handle = null;
  let queue = Promise.resolve();

  // One conversation with the sensor at a time: overlapping reads would
  // otherwise restart each other's measurement.
  const inTurn = (task) => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };

  const write = (command) => handle.i2cWrite(address, command.length, Buffer.from(command));

  const receive = async (length) => {
    const buffer = Buffer.alloc(length);
    await handle.i2cRead(address, length, buffer);
    return buffer;
  };

  const idleStatus = async () => {
    for (let poll = 0; poll < MAX_POLLS; poll++) {
      const [status] = await receive(1);
      if (!(status & STATUS_BUSY)) return status;
      await sleep(POLL_MS);
    }
    throw failure("ETIMEDOUT", "aht20 stayed busy");
  };

  const close = async () => {
    const closing = handle;
    handle = null;
    await closing?.close();
  };

  const start = async () => {
    handle = await openBus(busNumber);
    await sleep(POWER_ON_MS);
    await write(CMD_RESET);
    await sleep(RESET_MS);
    if ((await idleStatus()) & STATUS_CALIBRATED) return;

    await write(CMD_INIT);
    await sleep(INIT_MS);
    if (!((await idleStatus()) & STATUS_CALIBRATED)) {
      throw failure("ECAL", "aht20 did not calibrate");
    }
  };

  const measure = async () => {
    await write(CMD_MEASURE);
    await sleep(MEASURE_MS);
    await idleStatus();

    const data = await receive(7);
    if (crc8(data.subarray(0, 6)) !== data[6]) {
      throw failure("ECRC", "aht20 CRC check failed (corrupt read)");
    }
    const humidity = (data[1] << 12) | (data[2] << 4) | (data[3] >> 4);
    const temperature = ((data[3] & 0x0f) << 16) | (data[4] << 8) | data[5];
    return {
      temperature: round2((temperature * 200) / 0x100000 - 50) + calibrationOffset,
      humidity: round2((humidity * 100) / 0x100000),
    };
  };

  const read = () =>
    inTurn(async () => {
      try {
        if (!handle) await start();
        return await measure();
      } catch (err) {
        // The caller needs the read error; a close failure is only its echo.
        await close().catch((e) => console.error(`aht20 bus close failed: ${e.message}`));
        throw err;
      }
    });

  return {
    type: "aht20",

    // One measurement gives both values.
    read,

    async readTemperature() {
      return (await read()).temperature;
    },

    async readHumidity() {
      return (await read()).humidity;
    },

    cleanup: () => inTurn(close),
  };
};
