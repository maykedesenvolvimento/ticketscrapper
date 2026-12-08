/* Minimal ISO/IEC 18004 QR Code SVG generator (Byte mode, ECC Level L, Versions 1-5) */
(function (root) {
  'use strict';

  // Version 1..5 (single block, ECC Level L): [dataCodewords, ecCodewords]
  var VERSION_SPECS = [
    null,
    [19, 7],
    [34, 10],
    [55, 15],
    [80, 20],
    [108, 26],
  ];

  // GF(256) exp/log tables for primitive polynomial 0x11D
  var GF_EXP = new Uint8Array(512);
  var GF_LOG = new Uint8Array(256);
  (function initGalois() {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) {
      GF_EXP[j] = GF_EXP[j - 255];
    }
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(ecCount) {
    var poly = [1];
    for (var i = 0; i < ecCount; i++) {
      var next = new Array(poly.length + 1).fill(0);
      var factor = GF_EXP[i];
      for (var j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsComputeRemainder(data, ecCount) {
    var gen = rsGeneratorPoly(ecCount);
    var rem = new Uint8Array(ecCount);
    for (var i = 0; i < data.length; i++) {
      var factor = data[i] ^ rem[0];
      for (var j = 0; j < ecCount - 1; j++) {
        rem[j] = rem[j + 1] ^ gfMul(gen[j + 1], factor);
      }
      rem[ecCount - 1] = gfMul(gen[ecCount], factor);
    }
    return rem;
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') {
      return Array.from(new TextEncoder().encode(str));
    }
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
    return out;
  }

  function pickVersion(byteLen) {
    for (var v = 1; v < VERSION_SPECS.length; v++) {
      // 4 bits mode + 8 bits length + byteLen*8 <= dataCodewords*8
      if (byteLen + 2 <= VERSION_SPECS[v][0]) return v;
    }
    return 5;
  }

  function encodeData(bytes, version) {
    var dataCap = VERSION_SPECS[version][0];
    var ecCount = VERSION_SPECS[version][1];
    var maxBytes = dataCap - 2;
    var payload = bytes.length > maxBytes ? bytes.slice(0, maxBytes) : bytes;

    var bits = [];
    function pushBits(val, len) {
      for (var i = len - 1; i >= 0; i--) {
        bits.push((val >> i) & 1);
      }
    }

    pushBits(0b0100, 4); // Byte mode
    pushBits(payload.length, 8);
    for (var i = 0; i < payload.length; i++) {
      pushBits(payload[i], 8);
    }

    var totalDataBits = dataCap * 8;
    var termLen = Math.min(4, totalDataBits - bits.length);
    for (var t = 0; t < termLen; t++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    var codewords = [];
    for (var b = 0; b < bits.length; b += 8) {
      var cw = 0;
      for (var k = 0; k < 8; k++) cw = (cw << 1) | bits[b + k];
      codewords.push(cw);
    }

    var padBytes = [0xec, 0x11];
    var pIdx = 0;
    while (codewords.length < dataCap) {
      codewords.push(padBytes[pIdx % 2]);
      pIdx++;
    }

    var ecc = rsComputeRemainder(codewords, ecCount);
    var all = codewords.concat(Array.from(ecc));
    var outBits = [];
    for (var a = 0; a < all.length; a++) {
      for (var bit = 7; bit >= 0; bit--) {
        outBits.push((all[a] >> bit) & 1);
      }
    }
    return outBits;
  }

  function formatInfoBits(mask) {
    // ECC Level L = 01
    var data = (0b01 << 3) | mask;
    var rem = data;
    for (var i = 0; i < 10; i++) {
      rem = (rem << 1) ^ ((rem >> 9) * 0x537);
    }
    return ((data << 10) | (rem & 0x3ff)) ^ 0x5412;
  }

  function maskFn(mask, r, c) {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  }

  function buildMatrix(text) {
    var bytes = utf8Bytes(String(text || ''));
    var version = pickVersion(bytes.length);
    var size = 17 + version * 4;
    var bits = encodeData(bytes, version);

    var grid = Array.from({ length: size }, function () {
      return new Uint8Array(size);
    });
    var isFunc = Array.from({ length: size }, function () {
      return new Uint8Array(size);
    });

    function setFunc(r, c, val) {
      if (r >= 0 && r < size && c >= 0 && c < size) {
        grid[r][c] = val ? 1 : 0;
        isFunc[r][c] = 1;
      }
    }

    function drawFinder(top, left) {
      for (var r = -1; r <= 7; r++) {
        for (var c = -1; c <= 7; c++) {
          var inBox = r >= 0 && r <= 6 && c >= 0 && c <= 6;
          var dark =
            inBox &&
            (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
          setFunc(top + r, left + c, dark ? 1 : 0);
        }
      }
    }

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Alignment pattern for versions 2..5
    if (version >= 2) {
      var center = size - 7;
      for (var ar = -2; ar <= 2; ar++) {
        for (var ac = -2; ac <= 2; ac++) {
          var dist = Math.max(Math.abs(ar), Math.abs(ac));
          setFunc(center + ar, center + ac, dist !== 1 ? 1 : 0);
        }
      }
    }

    // Timing patterns
    for (var i = 8; i < size - 8; i++) {
      setFunc(6, i, i % 2 === 0 ? 1 : 0);
      setFunc(i, 6, i % 2 === 0 ? 1 : 0);
    }

    // Reserve format info strips
    for (var f = 0; f <= 8; f++) {
      setFunc(8, f, 0);
      setFunc(f, 8, 0);
    }
    for (var f2 = 0; f2 < 8; f2++) {
      setFunc(8, size - 1 - f2, 0);
    }
    for (var f3 = 0; f3 < 7; f3++) {
      setFunc(size - 1 - f3, 8, 0);
    }

    // Dark module
    setFunc(4 * version + 9, 8, 1);

    // Place data bits in 2-col zigzag
    var bitIdx = 0;
    var upward = true;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var step = 0; step < size; step++) {
        var row = upward ? size - 1 - step : step;
        for (var dx = 0; dx < 2; dx++) {
          var col = right - dx;
          if (!isFunc[row][col]) {
            grid[row][col] = bitIdx < bits.length ? bits[bitIdx++] : 0;
          }
        }
      }
      upward = !upward;
    }

    // Evaluate masks 0..7 and choose lowest penalty
    var bestMask = 0;
    var bestScore = Infinity;

    for (var m = 0; m < 8; m++) {
      var score = 0;
      for (var r = 0; r < size; r++) {
        var runVal = -1;
        var runLen = 0;
        for (var c = 0; c < size; c++) {
          var v = isFunc[r][c]
            ? grid[r][c]
            : grid[r][c] ^ (maskFn(m, r, c) ? 1 : 0);
          if (v === runVal) {
            runLen++;
            if (runLen === 5) score += 3;
            else if (runLen > 5) score += 1;
          } else {
            runVal = v;
            runLen = 1;
          }
        }
      }
      for (var c2 = 0; c2 < size; c2++) {
        var cRunVal = -1;
        var cRunLen = 0;
        for (var r2 = 0; r2 < size; r2++) {
          var v2 = isFunc[r2][c2]
            ? grid[r2][c2]
            : grid[r2][c2] ^ (maskFn(m, r2, c2) ? 1 : 0);
          if (v2 === cRunVal) {
            cRunLen++;
            if (cRunLen === 5) score += 3;
            else if (cRunLen > 5) score += 1;
          } else {
            cRunVal = v2;
            cRunLen = 1;
          }
        }
      }
      if (score < bestScore) {
        bestScore = score;
        bestMask = m;
      }
    }

    // Apply best mask to non-function modules
    for (var mr = 0; mr < size; mr++) {
      for (var mc = 0; mc < size; mc++) {
        if (!isFunc[mr][mc] && maskFn(bestMask, mr, mc)) {
          grid[mr][mc] ^= 1;
        }
      }
    }

    // Write 15-bit format information (MSB = bit 14 -> LSB = bit 0)
    var fmt = formatInfoBits(bestMask);
    var copy1Coords = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    var copy2Coords = [
      [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8],
      [size - 5, 8], [size - 6, 8], [size - 7, 8],
      [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5],
      [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1],
    ];
    for (var bIdx = 0; bIdx < 15; bIdx++) {
      var bitVal = (fmt >> (14 - bIdx)) & 1;
      grid[copy1Coords[bIdx][0]][copy1Coords[bIdx][1]] = bitVal;
      grid[copy2Coords[bIdx][0]][copy2Coords[bIdx][1]] = bitVal;
    }

    return { version: version, size: size, grid: grid };
  }

  function generateQrSvg(text, pixelSize) {
    var qr = buildMatrix(text);
    var quiet = 2;
    var total = qr.size + quiet * 2;
    var dim = pixelSize || 96;
    var pathParts = [];

    for (var r = 0; r < qr.size; r++) {
      for (var c = 0; c < qr.size; c++) {
        if (qr.grid[r][c]) {
          pathParts.push('M' + (c + quiet) + ',' + (r + quiet) + 'h1v1h-1z');
        }
      }
    }

    return (
      '<svg xmlns="http://www.w3.org/2000/svg" width="' +
      dim +
      '" height="' +
      dim +
      '" viewBox="0 0 ' +
      total +
      ' ' +
      total +
      '" shape-rendering="crispEdges">' +
      '<rect width="' +
      total +
      '" height="' +
      total +
      '" fill="#ffffff" rx="2"/>' +
      '<path d="' +
      pathParts.join('') +
      '" fill="#0b0d14"/>' +
      '</svg>'
    );
  }

  var api = { buildMatrix: buildMatrix, generateQrSvg: generateQrSvg };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.CticptuQr = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
