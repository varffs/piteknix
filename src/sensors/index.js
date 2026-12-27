import { isVirtualMode } from "../env.js";
import { cjsDefault } from "../utils/cjs.js";
import { createAht20Sensor } from "./aht20.js";
import { createDs18b20Sensor } from "./ds18b20.js";
import { createVirtualSensor } from "./virtual.js";

/**
 * Create a sensor with automatic hardware/virtual mode detection
 *
 * @param {Object} config - Sensor configuration
 * @param {string} config.type - Sensor type: "ds18b20" | "aht20" | "bme280"
 * @param {string} [config.id] - Sensor ID (for ds18b20)
 * @param {number} [config.address] - I2C address (for I2C sensors)
 * @param {number} [config.bus] - I2C bus number (default: 1)
 * @param {number} [config.calibrationOffset] - Temperature calibration offset
 * @param {Object} [config.virtual] - Virtual mode configuration
 * @returns {Promise<Sensor>} Sensor instance
 */
export const createSensor = async (config) => {
  if (isVirtualMode()) {
    return createVirtualSensor(config);
  }

  return createHardwareSensor(config);
};

/**
 * Create a hardware sensor (Pi only)
 */
const createHardwareSensor = async (config) => {
  const { type, id, address, bus = 1, calibrationOffset = 0 } = config;

  switch (type) {
    case "ds18b20":
      return createDs18b20Sensor({ id, calibrationOffset });

    case "aht20":
      return createAht20Sensor({ address, bus, calibrationOffset });

    case "bme280":
      return createBme280Sensor(address, bus, calibrationOffset);

    default:
      throw new Error(`Unknown sensor type: ${type}`);
  }
};

/**
 * BME280 I2C temperature/humidity/pressure sensor
 */
const createBme280Sensor = async (address = 0x76, bus = 1, calibrationOffset) => {
  const bme280 = cjsDefault(await import("bme280-sensor"));

  const sensor = await bme280.open({
    i2cBusNumber: bus,
    i2cAddress: address,
  });

  return {
    type: "bme280",

    async read() {
      const reading = await sensor.read();
      return {
        temperature: reading.temperature + calibrationOffset,
        humidity: reading.humidity,
        pressure: reading.pressure,
      };
    },

    async readTemperature() {
      const data = await this.read();
      return data.temperature;
    },

    async readHumidity() {
      const data = await this.read();
      return data.humidity;
    },

    async readPressure() {
      const data = await this.read();
      return data.pressure;
    },

    async cleanup() {
      await sensor.close();
    },
  };
};

export { createAht20Sensor } from "./aht20.js";
export { createDs18b20Sensor } from "./ds18b20.js";
export { createVirtualSensor } from "./virtual.js";
