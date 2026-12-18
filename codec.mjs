// Adapted from SheltonZhu/115driver v1.3.5, see licenses/115driver.txt
const N =
    0x8686980c0f5a24c4b9d43020cd2c22703ff3f450756529058b1cf88f09b8602136477198a6e2683149659bd122c33592fdb5ad47944ad1ea4d36c6b172aad6338c3bb6ac6227502d010993ac967d1aef00f0c8e038de2e4d3bc2ec368af2e9f10a6f1eda4f7262f136420c07c331b871bf139f74f3010e3c4fe57df3afb71683n,
  seed = [
    0xf0, 0xe5, 0x69, 0xae, 0xbf, 0xdc, 0xbf, 0x8a, 0x1a, 0x45, 0xe8, 0xbe,
    0x7d, 0xa6, 0x73, 0xb8, 0xde, 0x8f, 0xe7, 0xc4, 0x45, 0xda, 0x86, 0xc4,
    0x9b, 0x64, 0x8b, 0x14, 0x6a, 0xb4, 0xf1, 0xaa, 0x38, 0x01, 0x35, 0x9e,
    0x26, 0x69, 0x2c, 0x86, 0x00, 0x6b, 0x4f, 0xa5, 0x36, 0x34, 0x62, 0xa6,
    0x2a, 0x96, 0x68, 0x18, 0xf2, 0x4a, 0xfd, 0xbd, 0x6b, 0x97, 0x8f, 0x4d,
    0x8f, 0x89, 0x13, 0xb7, 0x6c, 0x8e, 0x93, 0xed, 0x0e, 0x0d, 0x48, 0x3e,
    0xd7, 0x2f, 0x88, 0xd8, 0xfe, 0xfe, 0x7e, 0x86, 0x50, 0x95, 0x4f, 0xd1,
    0xeb, 0x83, 0x26, 0x34, 0xdb, 0x66, 0x7b, 0x9c, 0x7e, 0x9d, 0x7a, 0x81,
    0x32, 0xea, 0xb6, 0x33, 0xde, 0x3a, 0xa9, 0x59, 0x34, 0x66, 0x3b, 0xaa,
    0xba, 0x81, 0x60, 0x48, 0xb9, 0xd5, 0x81, 0x9c, 0xf8, 0x6c, 0x84, 0x77,
    0xff, 0x54, 0x78, 0x26, 0x5f, 0xbe, 0xe8, 0x1e, 0x36, 0x9f, 0x34, 0x80,
    0x5c, 0x45, 0x2c, 0x9b, 0x76, 0xd5, 0x1b, 0x8f, 0xcc, 0xc3, 0xb8, 0xf5,
  ],
  client = [
    0x78, 0x06, 0xad, 0x4c, 0x33, 0x86, 0x5d, 0x18, 0x4c, 0x01, 0x3f, 0x46,
  ];
function derive(k, n) {
  return Array.from(
    { length: n },
    (_, i) => ((k[i] + seed[i * n]) & 255) ^ seed[n * (n - i - 1)],
  );
}
function xor(bytes, k) {
  const r = bytes.length % 4;
  return bytes.map((v, i) => v ^ k[(i < r ? i : i - r) % k.length]);
}
function applyPublicKey(bytes) {
  const x = bytes.reduce((x, b) => x * 256n + BigInt(b), 0n);
  let y = x;
  for (let i = 0; i < 16; i++) y = (y * y) % N;
  return ((y * x) % N)
    .toString(16)
    .padStart(256, "0")
    .match(/../g)
    .map((h) => parseInt(h, 16));
}
export function encode(params) {
  const key = crypto.getRandomValues(new Uint8Array(16));
  const buf = [
    ...key,
    ...xor(
      xor(
        new TextEncoder().encode(JSON.stringify(params)),
        derive(key, 4),
      ).reverse(),
      client,
    ),
  ];
  const out = [];
  while (buf.length) {
    const piece = buf.splice(0, 117);
    const pad = crypto
      .getRandomValues(new Uint8Array(125 - piece.length))
      .map((x) => 1 + (x % 255));
    out.push(...applyPublicKey([0, 2, ...pad, 0, ...piece]));
  }
  return {
    data: btoa(String.fromCharCode(...out)),
    decode(data) {
      const bytes = Array.from(atob(data), (c) => c.charCodeAt(0)),
        plain = [];
      if (bytes.length % 128 || bytes.length > 65536) throw Error();
      while (bytes.length) {
        const block = applyPublicKey(bytes.splice(0, 128)),
          i = block.indexOf(0, 2);
        if (i < 2) throw Error();
        plain.push(...block.slice(i + 1));
      }
      return JSON.parse(
        new TextDecoder().decode(
          Uint8Array.from(
            xor(
              xor(plain.slice(16), derive(plain, 12)).reverse(),
              derive(key, 4),
            ),
          ),
        ),
      );
    },
  };
}
