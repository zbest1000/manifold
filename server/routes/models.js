const express = require('express');
const { randomUUID: uuidv4 } = require('crypto');
const router = express.Router();
const { topicProblem } = require('../services/mqttMatch');
const { checkpoint, handleRevisionError } = require('../services/revision');
const { missingRefsMessage, brokenRefs } = require('../services/references');

// Models: multi-source attribute bindings published as one merged object at a
// UNS path (the contextualization layer).

// GET /api/models
router.get('/', (req, res) => {
  const { profiles, models, mqttManager } = req.app.locals.services;
  res.json({
    models: profiles.listIn('models').map((m) => {
      const broken = brokenRefs('models', m, { profiles, mqttManager });
      return broken.length ? { ...m, broken } : m;
    }),
    status: models.getStatus()
  });
});

/** Why a model definition cannot be saved, or null. Shared with the bundle import. */
function validateModel({ target, attributes }) {
  if (!target?.brokerId || !target?.topic) return 'target.brokerId and target.topic are required';
  const tp = topicProblem(target.topic);
  if (tp) return `target.topic "${target.topic}" ${tp}`;
  if (!Array.isArray(attributes) || attributes.length === 0) return 'attributes[] is required';
  for (const a of attributes) {
    if (!a?.name || !a.source?.brokerId || !a.source?.topic) return 'each attribute needs a name and a source { brokerId, topic }';
    if (a.source.brokerId === target.brokerId && a.source.topic === target.topic) return `attribute "${a.name}" sources the model's own output topic (loop)`;
  }
  return null;
}

// POST /api/models { id?, name, enabled, target, publishMode, intervalMs?, attributes, envelope?, staleMs? }
// envelope: publish each attribute as a {v,t,q} value/time/quality envelope; staleMs: age after which
// an attribute's quality drops to uncertain (64).
router.post('/', (req, res) => {
  const { profiles, models, mqttManager } = req.app.locals.services;
  const { id, name, enabled, target, publishMode, intervalMs, attributes, envelope, staleMs } = req.body || {};
  const expectRev = checkpoint(req, res, profiles, 'models', id, () => profiles.getIn('models', id));
  if (expectRev === false) return;
  const problem = validateModel(req.body || {});
  if (problem) return res.status(400).json({ error: problem });
  const next = {
    name: name || null,
    enabled: enabled !== false,
    target: { brokerId: target.brokerId, topic: target.topic, retain: Boolean(target.retain) },
    publishMode: publishMode === 'interval' ? 'interval' : 'on-change',
    intervalMs: Number(intervalMs) > 0 ? Number(intervalMs) : 5000,
    // The engine has always honoured these; without persisting them here the
    // TVQ envelope could not be switched on from the API, UI or MCP.
    envelope: Boolean(envelope),
    staleMs: Number(staleMs) > 0 ? Number(staleMs) : 60_000,
    attributes
  };
  const missing = missingRefsMessage('models', next, { profiles, mqttManager });
  if (missing) return res.status(400).json({ error: missing });
  let saved;
  try {
    saved = profiles.upsertIn('models', id || uuidv4(), next, { expectRev });
  } catch (error) {
    if (handleRevisionError(res, error, (x) => x)) return;
    throw error;
  }
  models.syncTimers();
  res.status(201).json(saved);
});

// DELETE /api/models/:id
router.delete('/:id', (req, res) => {
  const { profiles, models } = req.app.locals.services;
  if (!profiles.removeIn('models', req.params.id)) {
    return res.status(404).json({ error: 'Model not found' });
  }
  models.syncTimers();
  res.json({ removed: req.params.id });
});

module.exports = router;
module.exports.validateModel = validateModel;
