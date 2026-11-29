// Structural parse of a Qualcomm Firehose programmer (PLAN.md §10, check 1 + the input for check 2).
// Pure: works on bytes in the browser, the companion server and Electron alike.

export interface ParsedLoader {
  isArmElf32: boolean;
  segments: number;
  /** DER certificates found in the hash/signature segment, leaf first. */
  certificates: Uint8Array[];
}

export function parseLoader(d: Uint8Array): ParsedLoader {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const isElf = d.length > 0x34 && d[0] === 0x7f && d[1] === 0x45 && d[2] === 0x4c && d[3] === 0x46;
  const is32 = isElf && d[4] === 1 && d[5] === 1; // ELFCLASS32, little endian
  const isArm = is32 && v.getUint16(0x12, true) === 40; // EM_ARM
  const segments = is32 ? v.getUint16(0x2c, true) : 0;

  // Certificates are DER SEQUENCEs (30 82 len) whose first element is again a SEQUENCE (tbsCertificate).
  const certificates: Uint8Array[] = [];
  for (let i = 0; i + 8 < d.length; ) {
    if (d[i] === 0x30 && d[i + 1] === 0x82) {
      const len = ((d[i + 2]! << 8) | d[i + 3]!) + 4;
      if (len > 600 && len < 2500 && d[i + 4] === 0x30 && d[i + 5] === 0x82 && i + len <= d.length) {
        certificates.push(d.subarray(i, i + len));
        i += len;
        continue;
      }
    }
    i++;
  }
  return { isArmElf32: isArm, segments, certificates };
}
