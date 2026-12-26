'use strict';

const express = require('express');
const router = express.Router();
const exportArtifacts = require('../services/exportArtifacts');
const { ExportError } = exportArtifacts;

/**
 * Exportable artifacts: spec pack, Manifold bundle and broker rule configs for mappings, pipelines
 * and models, with sample inputs and the outputs Manifold produces for them.
 *
 *   GET  /api/exports                  what can be exported, the artifact kinds and broker targets
 *   POST /api/exports/preview          file list, coverage per broker target, warnings (no archive)
 *   POST /api/exports/download         the archive (application/zip)
 *   POST /api/exports/bundle/inspect   what a bundle holds and needs, against this instance
 *   POST /api/exports/bundle/import    import a bundle (the only route here that changes settings)
 *
 * Every route here is admin only (ADMIN_ONLY_PATHS in authConfig.js): an export gathers settings
 * and captured plant values into one file.
 * Every POST is recorded by the audit log like any other non-GET request.
 */

function context(req) {
  const s = req.app.locals.services;
  return { profiles: s.profiles, mqttManager: s.mqttManager, bindings: s.bindings, devices: s.devices, iot: s.iot, version: req.app.locals.runtime?.version };
}

function sendError(res, error) {
  if (error instanceof ExportError) {
    return res.status(error.status).json({ error: error.message, ...(error.details ? { details: error.details } : {}), ...(error.missing ? { missing: error.missing } : {}) });
  }
  throw error;
}

// GET /api/exports
router.get('/', (req, res) => {
  res.json({
    ...exportArtifacts.listExportable(context(req)),
    artifacts: [
      { id: 'spec', name: 'Spec pack', description: 'Topic tree, tag list (CSV), JSON Schemas, an AsyncAPI document and a written specification. Needs no particular product.' },
      { id: 'bundle', name: 'Manifold bundle', description: 'The selected items as a file another Manifold can import. Holds no credentials.' },
      { id: 'brokers', name: 'Broker rule configs', description: 'Rule configurations for MQTT brokers, with a report of what was translated.' }
    ],
    brokerTargets: exportArtifacts.listTargets()
  });
});

// POST /api/exports/preview { selection, artifacts?, brokerTargets?, includeSamples?, samples?, maxSamples? }
router.post('/preview', async (req, res) => {
  try {
    const { preview } = await exportArtifacts.buildExport(req.body, context(req));
    res.json(preview);
  } catch (error) {
    sendError(res, error);
  }
});

// POST /api/exports/download (same body) -> the ZIP archive
router.post('/download', async (req, res) => {
  let archive;
  try {
    archive = await exportArtifacts.buildArchive(req.body, context(req));
  } catch (error) {
    return sendError(res, error);
  }
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${archive.fileName}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(archive.buffer);
});

// POST /api/exports/bundle/inspect { bundle }
router.post('/bundle/inspect', (req, res) => {
  const bundle = req.body?.bundle;
  if (bundle === undefined) return res.status(400).json({ error: 'bundle is required (the content of manifold-bundle.json)' });
  res.json(exportArtifacts.inspectBundle(bundle, context(req)));
});

// POST /api/exports/bundle/import { bundle, mapping: { '<kind>:<id>': '<local id>' }, existing?: 'copy' | 'replace' }
// Applies nothing unless the whole bundle is valid and every dependency is mapped. Imported items are stored switched off.
router.post('/bundle/import', async (req, res) => {
  const { bundle, mapping, existing } = req.body || {};
  if (bundle === undefined) return res.status(400).json({ error: 'bundle is required (the content of manifold-bundle.json)' });
  let result;
  try {
    result = exportArtifacts.importBundle(bundle, { mapping, existing }, context(req));
  } catch (error) {
    return sendError(res, error);
  }
  // Same follow-up as the editors: the engines pick the new (switched off) items up now.
  const { bindings, models } = req.app.locals.services;
  try {
    bindings?.reconcile?.();
    await bindings?.syncMonitors?.();
    models?.syncTimers?.();
  } catch (error) {
    console.warn(`bundle import: ${error.message}`);
  }
  res.status(201).json(result);
});

module.exports = router;
