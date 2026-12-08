import { test } from "node:test";
import assert from "node:assert/strict";
import { createHaDevice, createHaLink, createFakeConnect } from "./index.js";

const device = () => createHaDevice({ id: "polyteknix", name: "Polytunnel", model: "Raspberry Pi Zero" });
const parse = (m) => JSON.parse(m.payload);

test("device topics are namespaced by id; HA status uses the discovery prefix", () => {
  const d = device();
  assert.equal(d.topics.status, "polyteknix/status");
  assert.equal(d.topics.state, "polyteknix/state");
  assert.equal(d.topics.haStatus, "homeassistant/status");
});

test("ids must be plain slugs (they become topics and HA unique_ids)", () => {
  assert.throws(() => createHaDevice({ id: "poly teknix", name: "x" }), /id/);
  assert.throws(() => createHaDevice({ id: "poly/tek", name: "x" }), /id/);
  assert.throws(() => device().sensor({ key: "a b", name: "x" }), /key/);
});

test("sensor discovery: retained config with availability, device block and template", () => {
  const m = device().sensor({ key: "outdoor_t", name: "Outdoor temperature", deviceClass: "temperature", unit: "°C" });
  assert.equal(m.topic, "homeassistant/sensor/polyteknix/outdoor_t/config");
  assert.equal(m.retain, true);
  const c = parse(m);
  assert.equal(c.unique_id, "polyteknix_outdoor_t");
  assert.equal(c.state_topic, "polyteknix/state");
  assert.equal(c.value_template, "{{ value_json.outdoor_t }}");
  assert.equal(c.availability_topic, "polyteknix/status");
  assert.equal(c.device_class, "temperature");
  assert.equal(c.unit_of_measurement, "°C");
  assert.equal(c.state_class, "measurement");
  assert.deepEqual(c.device.identifiers, ["polyteknix"]);
  assert.equal(c.device.manufacturer, "piteknix");
  assert.equal(c.device.model, "Raspberry Pi Zero");
});

test("sensor without a device class omits the field rather than sending null", () => {
  const c = parse(device().sensor({ key: "count", name: "Count" }));
  assert.equal("device_class" in c, false);
  assert.equal("unit_of_measurement" in c, false);
});

test("event discovery publishes on its own topic", () => {
  const d = device();
  const c = parse(d.event({ key: "button", name: "Button", eventTypes: ["press", "hold"] }));
  assert.equal(c.state_topic, "polyteknix/button");
  assert.deepEqual(c.event_types, ["press", "hold"]);
  assert.equal(d.eventPayload("button", "press", { request_id: "r1" }).topic, "polyteknix/button");
  assert.deepEqual(JSON.parse(d.eventPayload("button", "press", { request_id: "r1" }).payload), {
    event_type: "press",
    request_id: "r1",
  });
});

test("removal is an empty retained config, which deletes the entity in HA", () => {
  const m = device().removal("sensor", "outdoor_t");
  assert.equal(m.topic, "homeassistant/sensor/polyteknix/outdoor_t/config");
  assert.equal(m.payload, "");
  assert.equal(m.retain, true);
});

test("state payload rounds to 0.1 and sends null for missing or bad readings", () => {
  const p = JSON.parse(device().statePayload({ a: 12.345, b: NaN, c: undefined, d: null, e: Infinity, f: "x", g: -0.04 }));
  assert.deepEqual(p, { a: 12.3, b: null, c: null, d: null, e: null, f: null, g: 0 });
});

const linkWith = (opts = {}) => {
  const fake = createFakeConnect();
  const d = device();
  const discovery = [d.sensor({ key: "t", name: "T" })];
  const events = { connection: [], ha: [], messages: [] };
  const link = createHaLink({
    url: "mqtt://broker",
    connect: fake.connect,
    device: d,
    getDiscovery: () => discovery,
    onConnectionChange: (up) => events.connection.push(up),
    onHaStatus: (s) => events.ha.push(s),
    onMessage: (topic, payload) => events.messages.push([topic, payload]),
    ...opts,
  });
  return { fake, d, link, events };
};

test("link sets a retained offline Last Will under the device id", () => {
  const { fake } = linkWith();
  assert.equal(fake.client.url, "mqtt://broker");
  assert.equal(fake.client.options.clientId, "polyteknix");
  assert.deepEqual(fake.client.options.will, { topic: "polyteknix/status", payload: "offline", retain: true });
});

test("on connect: online, discovery, HA status subscription, connection up", () => {
  const { fake, events } = linkWith({ subscriptions: ["polyteknix/cmd"] });
  fake.client.connectNow();
  const [first, second] = fake.client.published;
  assert.deepEqual(first, { topic: "polyteknix/status", payload: "online", retain: true });
  assert.equal(second.topic, "homeassistant/sensor/polyteknix/t/config");
  assert.deepEqual(fake.client.subscribed, ["homeassistant/status", "polyteknix/cmd"]);
  assert.deepEqual(events.connection, [true]);
});

test("every reconnect re-announces (a broker restart forgets non-retained state)", () => {
  const { fake, events } = linkWith();
  fake.client.connectNow();
  fake.client.drop();
  fake.client.connectNow();
  assert.equal(fake.client.published.filter((m) => m.payload === "online").length, 2);
  assert.deepEqual(events.connection, [true, false, true]);
});

test("HA coming online republishes discovery; offline does not", () => {
  const { fake, events } = linkWith();
  fake.client.connectNow();
  const before = fake.client.published.length;
  fake.client.deliver("homeassistant/status", "offline");
  assert.equal(fake.client.published.length, before);
  fake.client.deliver("homeassistant/status", "online");
  assert.equal(fake.client.published.length, before + 1);
  assert.deepEqual(events.ha, ["offline", "online"]);
});

test("junk on the HA status topic is ignored", () => {
  const { fake, events } = linkWith();
  fake.client.connectNow();
  fake.client.deliver("homeassistant/status", "maybe");
  assert.deepEqual(events.ha, []);
});

test("other messages go to onMessage as text; a throwing handler doesn't kill the link", () => {
  const { fake, events } = linkWith({
    onMessage: (topic, payload) => {
      events.messages.push([topic, payload]);
      throw new Error("handler bug");
    },
  });
  fake.client.connectNow();
  fake.client.deliver("polyteknix/cmd", Buffer.from("hi"));
  fake.client.deliver("polyteknix/cmd", "again");
  assert.deepEqual(events.messages, [
    ["polyteknix/cmd", "hi"],
    ["polyteknix/cmd", "again"],
  ]);
});

test("publishState sends readings to the state topic, not retained by default", () => {
  const { fake, link } = linkWith();
  fake.client.connectNow();
  link.publishState({ t: 4.26 });
  assert.deepEqual(fake.client.published.at(-1), { topic: "polyteknix/state", payload: '{"t":4.3}', retain: false });
});

test("discovery is read fresh on each announce (entities can change at runtime)", () => {
  const fake = createFakeConnect();
  const d = device();
  let list = [d.sensor({ key: "a", name: "A" })];
  createHaLink({ url: "mqtt://b", connect: fake.connect, device: d, getDiscovery: () => list });
  fake.client.connectNow();
  list = [d.sensor({ key: "b", name: "B" })];
  fake.client.deliver("homeassistant/status", "online");
  assert.equal(fake.client.published.at(-1).topic, "homeassistant/sensor/polyteknix/b/config");
});

test("end() says offline itself (the Will only fires on an unclean drop)", async () => {
  const { fake, link } = linkWith();
  fake.client.connectNow();
  await link.end();
  assert.deepEqual(fake.client.published.at(-1), { topic: "polyteknix/status", payload: "offline", retain: true });
  assert.equal(fake.client.ended, true);
});

test("fake connect logs publishes when given a logger (virtual mode without a broker)", () => {
  const lines = [];
  const fake = createFakeConnect({ log: (l) => lines.push(l), autoConnect: false });
  const client = fake.connect("mqtt://x", {});
  client.publish("a/b", "1", { retain: true });
  assert.deepEqual(lines, ["mqtt → a/b (retained): 1"]);
});
