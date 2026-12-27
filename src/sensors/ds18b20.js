import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { classifyDs18b20 } from "./diagnose.js";

const SYSFS_ROOT = "/sys/bus/w1/devices";
const FAMILY_PREFIX = "28-"; // 1-Wire family code of the DS18B20

const failure = (code, message) => Object.assign(new Error(message), { code });

/**
 * Parse the kernel's w1_slave file to degrees C, at full resolution.
 *
 *   57 01 4b 46 7f ff 0c 10 8d : crc=8d YES
 *   57 01 4b 46 7f ff 0c 10 8d t=21437
 */
const parseSlave = (id, content) => {
  const [status] = content.split("\n");

  if (/\bNO\s*$/.test(status)) {
    throw failure("ECRC", `ds18b20 ${id}: CRC check failed (corrupt read)`);
  }
  // A data line held low reads as nine zero bytes, whose CRC is also zero, so
  // the kernel says YES and t=0. A real frame is never all zeros: the
  // configuration byte always has its low bits set.
  if (/^(00 ){9}/.test(status)) {
    throw failure("ECRC", `ds18b20 ${id}: all-zero frame (data line held low)`);
  }

  const match = content.match(/\bt=(-?\d+)/);
  if (!/\bYES\s*$/.test(status) || !match) {
    throw failure("EPARSE", `ds18b20 ${id}: no temperature in w1_slave`);
  }
  return Number(match[1]) / 1000;
};

/**
 * DS18B20 1-Wire temperature sensor, read through the kernel's w1_therm module.
 *
 * Filesystem errors pass through with their own codes (ENOENT = probe absent).
 * `sysfsRoot` points tests at a temp directory.
 */
export const createDs18b20Sensor = async ({ id, calibrationOffset = 0, sysfsRoot = SYSFS_ROOT } = {}) => {
  const rawRead = async () => parseSlave(id, await readFile(join(sysfsRoot, String(id), "w1_slave"), "utf8"));

  const listSensors = async () => (await readdir(sysfsRoot)).filter((name) => name.startsWith(FAMILY_PREFIX));

  const readTemperature = async () => (await rawRead()) + calibrationOffset;

  return {
    type: "ds18b20",

    async read() {
      return { temperature: await readTemperature() };
    },

    readTemperature,

    listSensors,

    async diagnose() {
      let busDevices = [];
      try {
        busDevices = await listSensors();
      } catch (e) {
        return { status: "error", detail: `1-wire bus error: ${e.message}`, busDevices: [], targetPresent: false, lastError: { code: e.code ?? null, message: e.message } };
      }
      let reading = null;
      let error = null;
      try {
        reading = await rawRead(); // raw: the 85.0 power-on check must not see the offset
      } catch (e) {
        error = e;
      }
      return classifyDs18b20({ id, busDevices, reading, error });
    },

    async cleanup() {
      // Nothing held between reads
    },
  };
};
