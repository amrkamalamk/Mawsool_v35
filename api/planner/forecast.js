
/**
 * Vercel Serverless Function: Staffing Planner Forecast Engine
 * Path: /api/planner/forecast.js
 * 
 * ARCHITECTURE RULES:
 * 1. Single Genesys Analytics Query for past 14 days.
 * 2. Scope: All queues in organization (no filter).
 * 3. All demand modeling done in-memory.
 * 4. Baghdad Time Sync (UTC+3). 00:00-03:00 belongs to previous business day.
 * 5. Intensity = (Calls * AHT) / 3600. Required = ceil(Intensity * 1.3).
 */

export default async function handler(req, res) {
  const REGION = 'mec1.pure.cloud';
  
  // Resolve Credentials: Use Env or Fallback to hardcoded UAE org keys
  const clientId = process.env.GENESYS_CLIENT_ID || 'ce4488b2-0651-48a8-9725-f91fb219dcff';
  const clientSecret = process.env.GENESYS_CLIENT_SECRET || 'JT5aQGA0Vr3N7cSr0TKgWli8Nk6DUKgZymF0kp0NICo';

  if (!clientId || !clientSecret) {
    return res.status(500).json({ 
      error: 'Credentials missing', 
      details: 'Check GENESYS_CLIENT_ID and SECRET in environment or constants.' 
    });
  }

  try {
    // 1. OAuth
    const authHeader = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const authRes = await fetch(`https://login.${REGION}/oauth/token`, {
      method: 'POST',
      headers: { 'Authorization': `Basic ${authHeader}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials'
    });
    
    if (!authRes.ok) throw new Error('OAuth authentication failed with Genesys Cloud.');
    const { access_token } = await authRes.json();

    // 2. Interval: Last 14 full days
    const now = new Date();
    const start = new Date(now.getTime() - (15 * 24 * 60 * 60 * 1000)); // 15 days to catch shift
    const interval = `${start.toISOString().split('.')[0]}Z/${now.toISOString().split('.')[0]}Z`;

    // 3. SINGLE ANALYTICS QUERY (MANDATORY RULE)
    // No queueId filter = all queues in organization.
    const query = {
      interval: interval,
      granularity: "PT1H",
      metrics: ["nAnswered", "tHandle"],
      groupBy: ["queueId"]
    };

    const aggRes = await fetch(`https://api.${REGION}/api/v2/analytics/conversations/aggregates/query`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(query)
    });

    if (!aggRes.ok) throw new Error('Analytics aggregate query failed.');
    const data = await aggRes.json();
    const results = data.results || [];

    if (results.length === 0) throw new Error('No historical traffic data found in the last 14 days.');

    // 4. IN-MEMORY AGGREGATION
    // Map PT1H buckets to [DayOfWeek][Hour]
    const historyMap = {}; 

    results.forEach(group => {
      (group.data || []).forEach(bucket => {
        const utcDate = new Date(bucket.interval.split('/')[0]);
        // Shift to Baghdad Time (UTC+3)
        const bagDate = new Date(utcDate.getTime() + (3 * 60 * 60 * 1000));
        
        const hour = bagDate.getUTCHours();
        let dow = bagDate.getUTCDay();

        // Baghdad Business Day Shift: 00:00 - 02:59 belongs to previous day
        if (hour < 3) {
          dow = (dow + 6) % 7; 
        }

        const metrics = bucket.metrics || [];
        const answered = metrics.find(m => m.metric === 'nAnswered')?.stats?.count || 0;
        const tHandle = metrics.find(m => m.metric === 'tHandle')?.stats?.sum || 0;
        const hCount = metrics.find(m => m.metric === 'tHandle')?.stats?.count || 0;

        const key = `${dow}-${hour}`;
        if (!historyMap[key]) historyMap[key] = { answered: 0, tHandle: 0, hCount: 0 };
        
        historyMap[key].answered += answered;
        historyMap[key].tHandle += tHandle;
        historyMap[key].hCount += hCount;
      });
    });

    // 5. FORECAST GENERATION (7 Days Forward)
    // Operating Window: 09:00 -> 03:00 (+1 day)
    const forecast = [];
    const operatingHours = [9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,0,1,2];

    for (let d = 0; d < 7; d++) {
      for (const h of operatingHours) {
        const key = `${d}-${h}`;
        const stats = historyMap[key];
        
        // We divide by 2 because we have a 14-day history (2 of each DOW)
        const avgAnswered = stats ? (stats.answered / 2) : 0;
        const avgAht = stats && stats.hCount > 0 ? (stats.tHandle / 1000 / stats.hCount) : 0;

        // Intensity: (CallsPerHour * AHT) / 3600
        const intensity = (avgAnswered * avgAht) / 3600;
        
        // Staffing: ceil(intensity * 1.3) [30% Shrinkage]
        const required = Math.ceil(intensity * 1.3);

        forecast.push({
          hour: h,
          dayOfWeek: d,
          requiredAgents: Math.max(required, 1),
          avgCalls: Math.round(avgAnswered * 10) / 10,
          avgAht: Math.round(avgAht)
        });
      }
    }

    return res.status(200).json({
      intervals: forecast,
      generatedAt: new Date().toISOString()
    });

  } catch (err) {
    console.error('Forecast Engine Failure:', err);
    return res.status(500).json({ error: 'Forecast engine failure', details: err.message });
  }
}
