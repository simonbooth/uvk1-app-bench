// The radio's USB-C serial port (CDC) as app_overlay.c serves it to apps:
// serial_ctl / serial_read / serial_write on port 0 (APP_SERIAL_USB), a 256-byte
// receive ring that reports a lap (APP_SERIAL_LOST), writes refused without a
// host (DTR). The host side is the page's terminal, or a real serial port of the
// computer through Web Serial (Chrome, Edge).
(function (root) {
  'use strict';
  const OK = 0x01, HOST = 0x02, LOST = 0x04, TIMEOUT = 0x08, ENUM = 0x10, RING = 256;

  class UsbSerial {
    constructor() {
      this.host = true;                  // a host has the port open (DTR)
      this.enumCount = 1;                // bumped when a host (re)connects
      this.seenEnum = 1;
      this.evt = 0;
      this.rx = [];                      // bytes from the host, not read yet
      this.lapped = false;
      this.claimed = false;              // the app's first serial call claims the port
      this.onAppWrite = null;            // (Uint8Array) the app sent bytes
      this.onChange = null;
      this.bridge = null;                // { port, reader, writer } for Web Serial
      this.stats = { toApp: 0, fromApp: 0 };
    }
    setHost(on) {
      if (on && !this.host) this.enumCount++;
      this.host = on;
      if (this.onChange) this.onChange();
    }
    // ---- the host side ----
    send(bytes) {                        // the host writes to the radio
      for (const b of bytes) this.rx.push(b & 255);
      this.stats.toApp += bytes.length;
      if (this.rx.length >= RING) { this.lapped = true; if (this.rx.length > 4 * RING) this.rx.splice(0, this.rx.length - 4 * RING); }
    }
    // app_serial_claim: at the app's first serial call the ring is flushed (bytes that
    // came before are dropped) and the enumeration count is taken as seen
    claim() {
      if (this.claimed) return;
      this.claimed = true; this.rx = []; this.lapped = false; this.seenEnum = this.enumCount;
    }
    // ---- the app side (env.serial for emu.js) ----
    ctl(port) {
      if (port !== 0) return 0;          // the K-plug port is not implemented in the firmware either
      this.claim();
      let st = OK | this.evt;
      this.evt = 0;
      if (this.host) st |= HOST;
      if (this.enumCount !== this.seenEnum) { this.seenEnum = this.enumCount; st |= ENUM; }
      return st;
    }
    read(port, len) {
      if (port !== 0) return new Uint8Array(0);
      this.claim();
      // 256 bytes or more unread: the ring was lapped; the firmware flushes it and
      // reports APP_SERIAL_LOST, reading on from the newest byte
      if (this.lapped || this.rx.length >= RING) { this.rx = []; this.lapped = false; this.evt |= LOST; return new Uint8Array(0); }
      return Uint8Array.from(this.rx.splice(0, Math.min(len, this.rx.length)));
    }
    write(port, bytes) {
      if (port !== 0) return false;
      this.claim();
      if (!this.host) return false;
      this.stats.fromApp += bytes.length;
      if (this.onAppWrite) this.onAppWrite(bytes);
      if (this.bridge && this.bridge.writer) this.bridge.writer.write(bytes).catch(() => {});
      return true;
    }
    release() { this.rx = []; this.lapped = false; this.claimed = false; }   // the loader drops what the app left unread

    // ---- a real serial port of the computer ----
    static bridgeSupported() { return !!(root.navigator && root.navigator.serial); }
    async connectBridge(baud) {
      const port = await root.navigator.serial.requestPort();
      await port.open({ baudRate: baud || 115200 });
      const writer = port.writable.getWriter();
      this.bridge = { port, writer, reader: null };
      this.setHost(true);
      (async () => {
        while (this.bridge && port.readable) {
          const reader = port.readable.getReader();
          this.bridge.reader = reader;
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value) this.send(value);
            }
          } catch (e) { /* the port went away */ } finally { reader.releaseLock(); }
          break;
        }
      })();
      if (this.onChange) this.onChange();
    }
    async disconnectBridge() {
      const b = this.bridge;
      this.bridge = null;
      if (!b) return;
      try { if (b.reader) await b.reader.cancel(); } catch (e) { /* ignore */ }
      try { b.writer.releaseLock(); } catch (e) { /* ignore */ }
      try { await b.port.close(); } catch (e) { /* ignore */ }
      if (this.onChange) this.onChange();
    }
  }

  root.UsbSerial = { UsbSerial, OK, HOST, LOST, TIMEOUT, ENUM };
})(typeof globalThis !== 'undefined' ? globalThis : this);
