const env = require('../../config/env');
const { AppError } = require('../../middleware/error');
const {
  getOrderDetails,
  getOrderStatusHistory,
  getRiderLocationAndEta,
  getDispatchOfferStats,
  classifyDelayReason,
} = require('./support.tools');

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function resolveOrderId(body) {
  if (body.order_id) return body.order_id;
  if (body.orderId) return body.orderId;
  if (typeof body.question === 'string') {
    const match = body.question.match(UUID_REGEX);
    if (match) return match[0];
  }
  throw new AppError(400, 'MISSING_ORDER_ID', 'Provide order_id in request body or question');
}

function buildGroundedAnswer({ question, order, tracking, delay, offerStats }) {
  const q = (question || '').toLowerCase();
  const isLateQuestion = q.includes('late') || q.includes('delay') || q.includes('slow') || q.includes('why');

  const statusText = `Order ${order.id} is currently ${order.status} (payment: ${order.payment_status}).`;
  const etaText =
    tracking.eta_seconds > 0
      ? ` Estimated delivery time is about ${tracking.eta_minutes} minute(s) (${tracking.eta_seconds}s).`
      : '';
  const locText = tracking.rider_location
    ? ` Rider last seen at (${tracking.rider_location.lat.toFixed(4)}, ${tracking.rider_location.lng.toFixed(4)}) ${tracking.rider_location.last_seen_seconds_ago}s ago.`
    : '';
  const offerText =
    order.status === 'READY' && !order.rider_id && (offerStats.EXPIRED > 0 || offerStats.DECLINED > 0)
      ? ` Dispatch stats: ${offerStats.EXPIRED} expired, ${offerStats.DECLINED} declined, ${offerStats.PENDING} pending.`
      : '';

  if (isLateQuestion) {
    return `${statusText} Delay classification: ${delay.code}. ${delay.summary}${offerText}${etaText}`;
  }

  return `${statusText} ${delay.summary}${locText}${etaText}`.trim();
}

async function maybeRefineWithLlm({ question, order, history, tracking, delay, offerStats }) {
  if (!env.OPENAI_API_KEY) return null;

  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.OPENAI_MODEL,
        temperature: 0,
        messages: [
          {
            role: 'system',
            content:
              'You are Tomato order support. Answer ONLY using the exact JSON tool outputs provided. Never invent a status, ETA, coordinate, or delay reason.',
          },
          {
            role: 'user',
            content: JSON.stringify({
              question,
              tool_outputs: { order, history, tracking, offer_stats: offerStats, delay },
            }),
          },
        ],
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    return typeof content === 'string' && content.trim() ? content.trim() : null;
  } catch (_err) {
    return null;
  }
}

async function askSupport({ body, user }) {
  const orderId = resolveOrderId(body);
  const question = body.question || 'Where is my order?';
  const toolCalls = [];

  // 1. Fetch order from DB (enforces access control)
  const order = await getOrderDetails(orderId, user);
  toolCalls.push({ tool: 'getOrderDetails', args: { order_id: orderId }, result: { id: order.id, status: order.status, payment_status: order.payment_status, rider_id: order.rider_id } });

  // 2. Fetch status history from DB
  const history = await getOrderStatusHistory(orderId);
  toolCalls.push({ tool: 'getOrderStatusHistory', args: { order_id: orderId }, result: { count: history.length, latest: history[history.length - 1] || null } });

  // 3. Fetch rider location + computed ETA from DB
  const tracking = await getRiderLocationAndEta(order);
  toolCalls.push({ tool: 'getRiderLocationAndEta', args: { order_id: orderId }, result: tracking });

  // 4. Fetch dispatch offer stats from DB
  const offerStats = await getDispatchOfferStats(orderId);
  toolCalls.push({ tool: 'getDispatchOfferStats', args: { order_id: orderId }, result: offerStats });

  // 5. Classify delay deterministically for ops
  const delay = classifyDelayReason({ order, riderLocation: tracking.rider_location, offerStats });
  toolCalls.push({ tool: 'classifyDelayReason', args: { order_id: orderId }, result: delay });

  const llmAnswer = await maybeRefineWithLlm({ question, order, history, tracking, delay, offerStats });
  const answer = llmAnswer || buildGroundedAnswer({ question, order, tracking, delay, offerStats });

  return {
    answer,
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    eta_seconds: tracking.eta_seconds,
    eta_minutes: tracking.eta_minutes,
    rider_location: tracking.rider_location,
    delay_reason: delay.code,
    delay_details: delay,
    offer_stats: offerStats,
    tool_calls: toolCalls,
    grounded: true,
    source: llmAnswer ? 'llm_with_db_tools' : 'db_tools',
  };
}

module.exports = { askSupport };
