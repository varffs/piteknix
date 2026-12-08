// Home Assistant over MQTT: discovery, availability and state for a piteknix
// device. Generalised from solarwaterteknix's src/ha.js + src/mqtt-link.js.
//
// The library does not depend on an MQTT client: the app passes `connect`
// (mqtt.connect on the Pi, createFakeConnect() in tests or virtual mode with
// no broker). Each app keeps its own entity list and command topics.

const SLUG = /^[a-z0-9_]{1,64}$/;

const r1 = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);

/**
 * Describe a device to Home Assistant.
 *
 * @param {Object} config
 * @param {string} config.id - Slug: topic prefix, client id and unique_id root
 * @param {string} config.name - Device name shown in HA
 * @param {string} [config.model]
 * @param {string} [config.manufacturer="piteknix"]
 * @param {string} [config.discoveryPrefix="homeassistant"]
 */
export const createHaDevice = ({ id, name, model, manufacturer = "piteknix", discoveryPrefix = "homeassistant" }) => {
  if (!SLUG.test(id ?? "")) throw new Error(`ha: device id must match ${SLUG}, got ${JSON.stringify(id)}`);

  const topics = {
    status: `${id}/status`, // online/offline, retained; offline is also the Last Will
    state: `${id}/state`, // readings JSON, one message for every sensor
    haStatus: `${discoveryPrefix}/status`, // HA's birth/will
  };
  const block = { identifiers: [id], name, manufacturer, ...(model ? { model } : {}) };

  const configTopic = (component, key) => {
    if (!SLUG.test(key ?? "")) throw new Error(`ha: entity key must match ${SLUG}, got ${JSON.stringify(key)}`);
    return `${discoveryPrefix}/${component}/${id}/${key}/config`;
  };
  const msg = (component, key, config) => ({
    topic: configTopic(component, key),
    payload: JSON.stringify({ ...config, unique_id: `${id}_${key}`, availability_topic: topics.status, device: block }),
    retain: true,
  });

  return {
    id,
    topics,

    /** A reading carried in the shared state JSON under `key`. */
    sensor: ({ key, name, deviceClass, unit, stateClass = "measurement" }) =>
      msg("sensor", key, {
        name,
        state_topic: topics.state,
        value_template: `{{ value_json.${key} }}`,
        ...(deviceClass ? { device_class: deviceClass } : {}),
        ...(unit ? { unit_of_measurement: unit } : {}),
        ...(stateClass ? { state_class: stateClass } : {}),
      }),

    /** An event entity (button presses etc.), on its own topic `<id>/<key>`. */
    event: ({ key, name, eventTypes }) =>
      msg("event", key, { name, state_topic: `${id}/${key}`, event_types: eventTypes }),

    /** The message that fires event `type` on event entity `key`. */
    eventPayload: (key, type, extra = {}) => ({
      topic: `${id}/${key}`,
      payload: JSON.stringify({ event_type: type, ...extra }),
      retain: false,
    }),

    /** Empty retained config: HA deletes the entity. */
    removal: (component, key) => ({ topic: configTopic(component, key), payload: "", retain: true }),

    /** Readings → state JSON. Rounded to 0.1; anything not a finite number is null (HA shows unknown). */
    statePayload: (readings) => JSON.stringify(Object.fromEntries(Object.entries(readings).map(([k, v]) => [k, r1(v)]))),
  };
};

/**
 * The MQTT connection. Every (re)connect re-announces the device (online,
 * discovery, subscriptions): a broker restart loses non-retained
 * subscriptions. HA coming online republishes discovery, because HA's own
 * birth message is not retained on every install.
 *
 * @param {Object} config
 * @param {string} config.url - Broker URL, e.g. mqtt://192.168.1.72
 * @param {Function} config.connect - (url, options) => client (mqtt.connect or a fake)
 * @param {Object} config.device - From createHaDevice
 * @param {Function} config.getDiscovery - () => discovery messages, read fresh on each announce
 * @param {string[]} [config.subscriptions] - Extra topics (commands from HA)
 * @param {Function} [config.onMessage] - (topic, text) for the extra topics
 * @param {Function} [config.onConnectionChange] - (up: boolean)
 * @param {Function} [config.onHaStatus] - ("online" | "offline")
 * @param {Object} [config.options] - Extra client options (username, password, ...)
 */
export const createHaLink = ({
  url,
  connect,
  device,
  getDiscovery,
  subscriptions = [],
  onMessage = () => {},
  onConnectionChange = () => {},
  onHaStatus = () => {},
  options = {},
}) => {
  const { topics } = device;
  const client = connect(url, {
    clientId: device.id,
    reconnectPeriod: 5000,
    ...options,
    will: { topic: topics.status, payload: "offline", retain: true },
  });

  const publish = (m) => client.publish(m.topic, m.payload, { retain: m.retain });
  const announceDiscovery = () => getDiscovery().forEach(publish);
  const safely = (fn, ...args) => {
    try {
      fn(...args);
    } catch (e) {
      console.error("ha: handler failed:", e.message);
    }
  };

  client.on("connect", () => {
    publish({ topic: topics.status, payload: "online", retain: true });
    announceDiscovery();
    client.subscribe([topics.haStatus, ...subscriptions]);
    safely(onConnectionChange, true);
  });
  const down = () => safely(onConnectionChange, false);
  client.on("close", down);
  client.on("offline", down);
  client.on("error", (e) => console.error("ha: mqtt:", e.message));
  client.on("message", (topic, payload) => {
    const text = String(payload);
    if (topic === topics.haStatus) {
      if (text !== "online" && text !== "offline") return;
      if (text === "online") announceDiscovery();
      safely(onHaStatus, text);
      return;
    }
    safely(onMessage, topic, text);
  });

  return {
    publish,
    publishState: (readings, { retain = false } = {}) =>
      publish({ topic: topics.state, payload: device.statePayload(readings), retain }),
    /** Graceful stop: say offline ourselves (the Will only fires on an unclean drop). */
    end() {
      publish({ topic: topics.status, payload: "offline", retain: true });
      return new Promise((resolve) => client.end(false, {}, resolve));
    },
  };
};

/**
 * An in-memory stand-in for mqtt.connect. Tests drive it by hand
 * (connectNow, deliver, drop); virtual mode can pass { log, autoConnect: true }
 * to run with no broker and see what would be sent.
 */
export const createFakeConnect = ({ log, autoConnect = false } = {}) => {
  const fake = { client: null };
  fake.connect = (url, options) => {
    const handlers = {};
    const emit = (event, ...args) => (handlers[event] ?? []).forEach((h) => h(...args));
    const client = {
      url,
      options,
      published: [],
      subscribed: [],
      ended: false,
      on(event, handler) {
        (handlers[event] ??= []).push(handler);
        return client;
      },
      publish(topic, payload, opts = {}) {
        const retain = Boolean(opts.retain);
        client.published.push({ topic, payload: String(payload), retain });
        log?.(`mqtt → ${topic}${retain ? " (retained)" : ""}: ${payload}`);
      },
      subscribe(list) {
        client.subscribed.push(...[].concat(list));
      },
      end(force, opts, cb) {
        client.ended = true;
        emit("close");
        cb?.();
      },
      connectNow: () => emit("connect"),
      drop: () => emit("close"),
      deliver: (topic, payload) => emit("message", topic, Buffer.from(String(payload))),
    };
    fake.client = client;
    if (autoConnect) setImmediate(() => emit("connect"));
    return client;
  };
  return fake;
};
