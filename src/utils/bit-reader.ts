/**
 * Reads bit fields and Exp-Golomb codes, most significant bit first. Reads past
 * the end return zeros and set `overrun`, so a parser checks once when it is done.
 */
export class BitReader {
  private position = 0;

  constructor(private readonly data: Uint8Array) {}

  get overrun(): boolean {
    return this.position > this.data.length * 8;
  }

  skip(count: number): void {
    this.position += count;
  }

  /** Up to 32 bits, unsigned. */
  bits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) value = value * 2 + this.bit();
    return value;
  }

  flag(): boolean {
    return this.bit() === 1;
  }

  /** ue(v) */
  unsignedGolomb(): number {
    let leadingZeros = 0;
    while (leadingZeros < 32 && !this.overrun && this.bit() === 0)
      leadingZeros++;
    return 2 ** leadingZeros - 1 + this.bits(leadingZeros);
  }

  /** se(v) */
  signedGolomb(): number {
    const code = this.unsignedGolomb();
    return code % 2 === 1 ? (code + 1) / 2 : -code / 2;
  }

  private bit(): number {
    const byte = this.data[this.position >> 3] ?? 0;
    const bit = (byte >> (7 - (this.position & 7))) & 1;
    this.position++;
    return bit;
  }
}
