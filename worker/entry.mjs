export default {
  async fetch(request, env, context) {
    const path = new URL(request.url).pathname;
    const headers = {
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    };

    try {
      if (path.startsWith('/calendar/')) {
        if (request.method !== 'GET' && request.method !== 'HEAD') throw fail(405, '지원하지 않는 요청이에요.');
        const snapshot = await env.DB.prepare('SELECT revision, rooms FROM shared_rooms WHERE id = 1').first();
        const room = calendarFeedRoom(JSON.parse(snapshot.rooms), path);
        if (!room) throw fail(404, '구독 주소를 찾을 수 없어요.');
        return new Response(request.method === 'HEAD' ? null : buildCalendarFeed(room, calendarFeedSubscriber(room, path)), {
          headers: { ...headers, 'Content-Type': 'text/calendar; charset=utf-8', 'X-Robots-Tag': 'noindex, nofollow' }
        });
      }
      if (!path.startsWith('/api/')) {
        const asset = Object.hasOwn(assets, path) && assets[path];
        if (!asset || request.method !== 'GET') throw fail(404, '페이지를 찾을 수 없어요.');
        const [type, content] = asset;
        const body = type === 'image/png' ? Uint8Array.from(atob(content), value => value.charCodeAt(0)) : content;
        return new Response(body, { headers: { ...headers, 'Content-Type': type } });
      }

      const route = path.slice(5);
      if (route === 'reminder-status' && request.method === 'GET') {
        return Response.json(await checkReminders(env), { headers });
      }
      if (route === 'web-push-key' && request.method === 'GET') {
        if (!env.WEB_PUSH_PUBLIC || !env.WEB_PUSH_PRIVATE) throw fail(503, '웹 알림을 준비 중이에요.');
        return Response.json({ key: env.WEB_PUSH_PUBLIC }, { headers });
      }
      const write = !['state', 'web-test', 'recover', 'invite-check', 'web-push-status'].includes(route);
      if (request.method !== (route === 'state' ? 'GET' : 'POST')) throw fail(405, '지원하지 않는 요청이에요.');
      const token = request.headers.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1];
      let body = {};
      if (request.method === 'POST') {
        const reader = request.body?.getReader();
        if (!reader) throw fail(400, '입력을 확인하세요.');
        const decoder = new TextDecoder();
        let input = '';
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > 8192) {
            await reader.cancel();
            throw fail(413, '입력이 너무 길어요.');
          }
          input += decoder.decode(value, { stream: true });
        }
        try { body = JSON.parse(input + decoder.decode()); } catch { throw fail(400, '입력을 확인하세요.'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, '입력을 확인하세요.');
      }

      let preparedCalendar;
      for (let attempt = 0; attempt < 6; attempt++) {
        const snapshot = await env.DB.prepare('SELECT revision, rooms FROM shared_rooms WHERE id = 1').first();
        const rooms = JSON.parse(snapshot.rooms);
        let result;
        if (calendarRoutes.has(route)) {
          preparedCalendar ??= await prepareCalendarAction(rooms, route, body, token, env.CALENDAR_SECRET);
          const operation = commitCalendarAction(rooms, preparedCalendar, token);
          result = operation.result;
          if (!operation.changed) return Response.json(result, { headers });
        } else {
          result = apply(rooms, route, body, token);
          if (route === 'state') result.calendarSync = calendarPublicState(rooms, token, env.CALENDAR_SECRET);
        }
        if (route === 'web-test') {
          const status = await sendWebPush(env, result, '이 기기의 테스트 알림입니다.');
          if (status === 404 || status === 410) throw fail(410, '알림 연결이 만료됐어요. 알림을 끈 뒤 다시 켜 주세요.');
          if (status < 200 || status >= 300) throw fail(502, '알림을 전송하지 못했어요. 알림 설정을 확인하고 다시 시도하세요.');
          return Response.json({ ok: true }, { headers });
        }
        if (!write || (route === 'add' && result.duplicate)) return Response.json(result, { headers });
        const updated = await env.DB.prepare(
          'UPDATE shared_rooms SET rooms = ?, revision = revision + 1 WHERE id = 1 AND revision = ?'
        ).bind(JSON.stringify(rooms), snapshot.revision).run();
        if (updated.meta.changes === 1) {
          if (route === 'add') {
            const webTargets = webPushRecipients(rooms, token, result);
            if (result.kind === 'event') {
              // The event is committed. A push failure must not cause the client to save it again.
              result.partnerPushScheduled = webTargets.length > 0;
              result.partnerPushStatus = await notifyWebPartner(env, webTargets, result.kind).catch(() => 'failed');
              console.info('Partner event push', result.partnerPushStatus);
            } else if (webTargets.length) {
              context.waitUntil(notifyWebPartner(env, webTargets, result.kind));
            }
          }
          return Response.json(result, { headers });
        }
      }
      throw fail(409, '다른 변경과 겹쳤어요. 다시 시도하세요.');
    } catch (error) {
      if (!error.status) console.error(error);
      return Response.json({ error: error.status ? error.message : '서버에 연결할 수 없어요.' },
        { headers, status: error.status || 500 });
    }
  }
};
