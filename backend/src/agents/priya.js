'use strict';
/**
 * agents/priya.js — PRIYA: LLM-Based Compliance Decision Maker (Agent 3)
 *
 * "Behind the firewall" — only callable with REGULATOR role JWT.
 *
 * Calls the Gemini API (gemini-2.0-flash) to produce a structured
 * compliance recommendation from LEXA output.
 *
 * Returns:
 *   { decision, rationale, confidence, recommendedAction,
 *     modelVersion, promptVersion, promptHash }
 *
 * promptHash = SHA-256 of the actual prompt text (hex), stored as contextHash
 * for provenance / audit trail.
 */

const https  = require('https');
const crypto = require('crypto');

const GEMINI_ENDPOINT_BASE =
  'https://generativelanguage.googleapis.com/v1beta/models';

/** SHA-256 hex of a string */
function sha256hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Build the structured prompt sent to Gemini.
 *
 * @param {object} lexaOutput
 * @returns {string}
 */
function buildPrompt(lexaOutput) {
  const {
    accountId,
    alertLevel,
    riskTier,
    kycStatus,
    tier1,
    history,
    crossBankMatch,
    otherBankEvents = [],
    sharedNationalId,
    combinedRiskScore,
    summary,
  } = lexaOutput;

  // Triggered rules with evidence
  const triggeredRules = (tier1?.rules ?? [])
    .filter(r => r.triggered)
    .map(r => `  - ${r.ruleId}: ${JSON.stringify(r.evidence)}`);

  const rulesSection = triggeredRules.length
    ? triggeredRules.join('\n')
    : '  (none)';

  const crossBankSection = crossBankMatch
    ? `YES — shared national_id ${sharedNationalId ?? 'redacted'} found in other-bank records. ` +
      `Prior cross-bank chain events: ${otherBankEvents.length}`
    : 'NO cross-bank match detected.';

  const prompt = `You are ARIA-PRIYA, a compliance AI for an Anti-Money Laundering (AML) platform.
You are analysing a suspicious account flagged by automated Tier-1 detection and cross-bank intelligence.
Your output MUST be valid JSON only — no markdown, no prose outside the JSON object.

=== CASE SUMMARY ===
Account ID       : ${accountId}
Alert Level      : ${alertLevel}
Risk Tier        : ${riskTier}
KYC Status       : ${kycStatus}
Combined Risk    : ${combinedRiskScore}/100
Summary          : ${summary}

=== 30-DAY ACCOUNT HISTORY ===
Transactions     : ${history?.txCount30d ?? 'N/A'}
Avg Amount       : ${history?.avgAmount != null ? history.avgAmount.toFixed(2) : 'N/A'}
Peer Count       : ${history?.peerCount ?? 'N/A'}
Total Volume     : ${history?.totalVolume != null ? history.totalVolume.toFixed(2) : 'N/A'}

=== TRIGGERED DETECTION RULES ===
${rulesSection}

=== CROSS-BANK INTELLIGENCE ===
${crossBankSection}

=== INSTRUCTIONS ===
Based on the above, provide your compliance recommendation as a JSON object with exactly these fields:
{
  "decision": "<ESCALATE|MONITOR|CLEAR>",
  "rationale": "<2-4 sentence explanation of your reasoning>",
  "confidence": "<HIGH|MEDIUM|LOW>",
  "recommendedAction": "<specific next step for the compliance officer>"
}

Rules for decision:
- ESCALATE: combinedRiskScore >= 70, or HIGH alert with cross-bank match, or structuring/round-trip evidence
- MONITOR:  combinedRiskScore 35-69, or MEDIUM alert, or single triggered rule
- CLEAR:    combinedRiskScore < 35, no triggered rules, all checks pass

Respond with valid JSON only.`;

  return prompt;
}

/**
 * Make a HTTPS POST request and return the response body as a string.
 * @param {string} url
 * @param {object} body
 * @returns {Promise<string>}
 */
function httpsPost(url, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const urlObj  = new URL(url);

    const options = {
      hostname: urlObj.hostname,
      path:     urlObj.pathname + urlObj.search,
      method:   'POST',
      headers:  {
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    };

    const req = https.request(options, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });

    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/**
 * Parse and validate the JSON decision block from Gemini's response.
 * @param {object} geminiResponse
 * @returns {{ decision, rationale, confidence, recommendedAction }}
 */
function extractDecision(geminiResponse) {
  const candidate = geminiResponse?.candidates?.[0];
  if (!candidate) throw new Error('Gemini returned no candidates');

  const text = candidate?.content?.parts?.[0]?.text ?? '';

  // Strip markdown code fences if Gemini wrapped the JSON
  const stripped = text.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/i, '').trim();

  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    throw new Error(`Gemini response is not valid JSON: ${stripped.slice(0, 200)}`);
  }

  const VALID_DECISIONS   = ['ESCALATE', 'MONITOR', 'CLEAR'];
  const VALID_CONFIDENCES = ['HIGH', 'MEDIUM', 'LOW'];

  const decision   = String(parsed.decision   ?? '').toUpperCase();
  const confidence = String(parsed.confidence ?? '').toUpperCase();

  if (!VALID_DECISIONS.includes(decision)) {
    throw new Error(`Invalid decision value from Gemini: ${decision}`);
  }
  if (!VALID_CONFIDENCES.includes(confidence)) {
    throw new Error(`Invalid confidence value from Gemini: ${confidence}`);
  }

  return {
    decision,
    rationale:         String(parsed.rationale         ?? ''),
    confidence,
    recommendedAction: String(parsed.recommendedAction ?? ''),
  };
}

/**
 * Run PRIYA — Gemini-backed compliance decision.
 *
 * @param {object} lexaOutput   — full LEXA output object
 * @param {object} [options]
 * @param {string} [options.modelVersion]   — e.g. 'gemini-2.0-flash'
 * @param {string} [options.promptVersion]  — e.g. 'v1'
 * @param {string} [options.geminiApiKey]   — overrides GEMINI_API_KEY env var
 * @returns {Promise<{
 *   decision: string,
 *   rationale: string,
 *   confidence: string,
 *   recommendedAction: string,
 *   modelVersion: string,
 *   promptVersion: string,
 *   promptHash: string
 * }>}
 */
async function runPriya(lexaOutput, options = {}) {
  const {
    modelVersion  = process.env.GEMINI_MODEL_VERSION ?? 'gemini-2.0-flash',
    promptVersion = process.env.PRIYA_PROMPT_VERSION  ?? 'v1',
    geminiApiKey  = process.env.GEMINI_API_KEY,
  } = options;

  if (!geminiApiKey) {
    throw Object.assign(
      new Error('GEMINI_API_KEY is not set — PRIYA cannot call the Gemini API'),
      { status: 503 },
    );
  }

  // ── Build prompt ────────────────────────────────────────────────────────────
  const prompt     = buildPrompt(lexaOutput);
  const promptHash = sha256hex(prompt);

  // ── Call Gemini REST API ────────────────────────────────────────────────────
  const url = `${GEMINI_ENDPOINT_BASE}/${encodeURIComponent(modelVersion)}:generateContent?key=${geminiApiKey}`;

  const requestBody = {
    contents: [
      {
        role:  'user',
        parts: [{ text: prompt }],
      },
    ],
    generationConfig: {
      temperature:     0.2,   // deterministic compliance output
      maxOutputTokens: 512,
      responseMimeType: 'application/json',
    },
  };

  let responseText;
  try {
    responseText = await httpsPost(url, requestBody);
  } catch (err) {
    throw Object.assign(
      new Error(`Gemini API request failed: ${err.message}`),
      { status: 502 },
    );
  }

  let geminiResponse;
  try {
    geminiResponse = JSON.parse(responseText);
  } catch {
    throw new Error(`Gemini API returned non-JSON: ${responseText.slice(0, 300)}`);
  }

  // Surface Gemini-level errors
  if (geminiResponse.error) {
    const e = geminiResponse.error;
    throw Object.assign(
      new Error(`Gemini API error ${e.code}: ${e.message}`),
      { status: e.code ?? 502 },
    );
  }

  // ── Parse decision ──────────────────────────────────────────────────────────
  const { decision, rationale, confidence, recommendedAction } =
    extractDecision(geminiResponse);

  return {
    decision,
    rationale,
    confidence,
    recommendedAction,
    modelVersion,
    promptVersion,
    promptHash,
  };
}

module.exports = { runPriya };
