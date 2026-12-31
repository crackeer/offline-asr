// AudioWorklet：把设备采样率（44.1k / 48k …）线性插值重采样到 16kHz 单声道 float32，
// 攒够 40ms（640 个样本）就用 postMessage 转移给主线程，再由主线程转给识别 Worker。
//
// 为什么要在这里重采样：tinyasr 只吃「单声道 float32 / 16kHz / [-1,1]」，
// 而 AudioContext 只能尽量贴近设备采样率；数据量小、抖动低，也避免主线程做 DSP。

class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.target = o.target || 16000;
    this.frameLen = o.frame || 640;
    this.ratio = sampleRate / this.target; // sampleRate 是 AudioWorkletGlobalScope 的全局变量
    this.rest = new Float32Array(0); // 上一块没消费完的样本（保证采样率换算不漂移）
    this.pos = 0; // 在当前拼接流里的读位置（浮点）
    this.frame = new Float32Array(this.frameLen);
    this.n = 0;
  }

  push(s) {
    this.frame[this.n++] = s;
    if (this.n < this.frameLen) return;
    const out = this.frame;
    this.frame = new Float32Array(this.frameLen);
    this.n = 0;
    this.port.postMessage(out, [out.buffer]); // 转移所有权，不拷贝
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length || !input[0]) return true;
    const ch = input[0];

    let src;
    if (this.rest.length) {
      src = new Float32Array(this.rest.length + ch.length);
      src.set(this.rest, 0);
      src.set(ch, this.rest.length);
    } else {
      src = ch;
    }

    let pos = this.pos;
    while (pos + 1 < src.length) {
      const i = pos | 0;
      const f = pos - i;
      this.push(src[i] * (1 - f) + src[i + 1] * f);
      pos += this.ratio;
    }

    // 留下最后一个样本，下一块接着用（不能让读数跨块丢掉小数部分，否则时间会慢）
    const keep = Math.max(0, Math.min(Math.floor(pos), src.length - 1));
    this.rest = src.slice(keep);
    this.pos = pos - keep;
    return true;
  }
}

registerProcessor('capture', CaptureProcessor);
