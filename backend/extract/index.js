// HTTP-triggered proxy that keeps the OpenAI key server-side.
// The key is read from the OPENAI_API_KEY app setting and is never sent to the browser.
module.exports = async function (context, req) {
  try {
    const body = req.body || {};
    const entity = (body.entity || '').toString().trim();
    if (!entity) {
      context.res = { status: 400, headers: { 'Content-Type': 'application/json' }, body: { error: 'entity is required' } };
      return;
    }

    const key = process.env.OPENAI_API_KEY;
    if (!key) {
      context.res = { status: 500, headers: { 'Content-Type': 'application/json' }, body: { error: 'Server is not configured with an OpenAI key.' } };
      return;
    }

    const platform = (body.platform || 'Unknown / discovery required').toString();
    const tone = (body.tone || 'Executive business assessment').toString();
    const notes = (body.notes || '').toString();
    const allowedModels = ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini'];
    const model = allowedModels.includes(body.model) ? body.model : 'gpt-4o';

    const system = 'You are a technical due-diligence analyst for CSI/Volaris. Extract a grounded technical business assessment of a software entity. Only assert facts you can reasonably support; mark anything uncertain as a discovery gap. Never invent a hosting platform. Respond ONLY with valid JSON matching the provided schema.';
    const keys = ['confidence', 'platformAssessment', 'executiveSummary', 'evidencePoints', 'technicalInfo', 'businessImplications', 'nextSteps', 'aiOpportunity', 'decision'];
    const user = `Entity: ${entity}\nSuspected platform: ${platform}\nDocument style: ${tone}\nEvidence notes provided by user:\n${notes || '(none)'}\n\nReturn JSON with exactly these keys: ${keys.join(', ')}. Array fields (evidencePoints, technicalInfo, businessImplications, nextSteps) should contain concise bullet strings; the rest are strings.`;

    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ]
      })
    });

    const text = await r.text();
    if (!r.ok) {
      let msg = r.status + ' ' + r.statusText;
      try { msg = (JSON.parse(text).error || {}).message || msg; } catch (_) {}
      context.res = { status: r.status, headers: { 'Content-Type': 'application/json' }, body: { error: msg } };
      return;
    }

    const data = JSON.parse(text);
    const content = ((data.choices || [])[0] || {}).message;
    const extracted = JSON.parse((content && content.content) || '{}');
    context.res = { status: 200, headers: { 'Content-Type': 'application/json' }, body: extracted };
  } catch (e) {
    context.res = { status: 500, headers: { 'Content-Type': 'application/json' }, body: { error: e.message } };
  }
};
