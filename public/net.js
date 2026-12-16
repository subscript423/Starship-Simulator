/*
 * Shared station networking. Every station page does:
 *
 *   const net = Net.connect('bridge', { init(m){}, state(m){}, log(m){}, status(ok){} });
 *   net.send({ t: 'helm', heading: 90, throttle: 0.5 });
 *
 * Handlers are looked up by the server message's `t` field. On any dropped
 * connection (sleeping laptop, flaky wifi) it reconnects with backoff and says
 * hello again, and the server replays the full picture in `init`.
 */
(function () {
  function connect(station, handlers) {
    let ws = null;
    let attempt = 0;

    function open() {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(proto + '://' + location.host + '/ws');

      ws.onopen = function () {
        attempt = 0;
        ws.send(JSON.stringify({ t: 'hello', station: station }));
        if (handlers.status) handlers.status(true);
      };
      ws.onmessage = function (e) {
        let m;
        try { m = JSON.parse(e.data); } catch (err) { return; }
        if (handlers[m.t]) handlers[m.t](m);
      };
      ws.onclose = function () {
        if (handlers.status) handlers.status(false);
        const wait = Math.min(500 * Math.pow(2, attempt++), 5000);
        setTimeout(open, wait);
      };
      ws.onerror = function () { try { ws.close(); } catch (err) {} };
    }

    open();

    return {
      send: function (obj) {
        if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
      },
    };
  }

  window.Net = { connect: connect };
})();
