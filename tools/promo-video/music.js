// Original background music for the promo video, made entirely in code (no samples or recordings, so there's nothing to
// license): a medieval-style piece in D minor with frame drums, a plucked lute, a bass string, a soft pad and a horn.
// A horn fanfare plays over the title card. The groove starts at the first scene change, and its tempo is set so the
// end card's drum hit lands on a downbeat. Soft swells lead into the other scene changes, and the music fades out with
// the video.
//   writeMusic(file, { total, cuts })   a 44.1 kHz stereo 16-bit WAV of `total` seconds; `cuts` are the scene
//                                       changes in seconds, the first starting the groove and the last the end card
'use strict';
const fs = require('fs');

const SR = 44100;
const mtof = m => 440 * Math.pow(2, (m - 69) / 12);
// D natural minor, as pitch classes, for the harmony a third under the melody
const SCALE = [2, 4, 5, 7, 9, 10, 0];
function scaleStep(m, steps) {
    let i = SCALE.indexOf(((m % 12) + 12) % 12);
    if (i < 0) return m - 3;
    let out = m;
    for (let s = 0; s < Math.abs(steps); s++) {
        const j = steps < 0 ? (i + SCALE.length - 1) % SCALE.length : (i + 1) % SCALE.length;
        let d = SCALE[j] - SCALE[i];
        if (steps < 0 && d > 0) d -= 12;
        if (steps > 0 && d < 0) d += 12;
        out += d;
        i = j;
    }
    return out;
}

// Seeded, so the same video always gets the same music
function seeded(seed) {
    let s = seed >>> 0;
    return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 * 2 - 1; };
}

function writeMusic(file, { total, cuts }) {
    const N = Math.ceil(total * SR);
    const L = new Float32Array(N), R = new Float32Array(N);     // dry
    const SL = new Float32Array(N), SRb = new Float32Array(N);  // reverb send
    const rand = seeded(2026);
    const fadeTail = (a, sec) => { const n = Math.min(a.length, Math.round(sec * SR)); for (let i = 0; i < n; i++) a[a.length - 1 - i] *= i / n; };

    // Constant-power pan, -1 left to 1 right
    function put(sig, t, gain, pan = 0, send = 0.3) {
        const gl = Math.cos((pan + 1) * Math.PI / 4), gr = Math.sin((pan + 1) * Math.PI / 4);
        const i0 = Math.round(t * SR);
        for (let i = 0; i < sig.length; i++) {
            const j = i0 + i;
            if (j < 0) continue;
            if (j >= N) break;
            const v = sig[i] * gain;
            L[j] += v * gl; R[j] += v * gr;
            SL[j] += v * gl * send; SRb[j] += v * gr * send;
        }
    }

    // ---- Instruments
    // Plucked string (Karplus-Strong): lute and bass
    function pluck(m, dur, { decay = 0.996, tone = 0.5 } = {}) {
        const len = Math.max(2, Math.round(SR / mtof(m) - 0.5));
        const ring = new Float32Array(len);
        let lp = 0;
        for (let i = 0; i < len; i++) { lp += tone * (rand() - lp); ring[i] = lp; }
        const out = new Float32Array(Math.floor(dur * SR));
        let idx = 0;
        for (let i = 0; i < out.length; i++) {
            const a = ring[idx], b = ring[(idx + 1) % len];
            out[i] = a;
            ring[idx] = decay * 0.5 * (a + b);
            idx = (idx + 1) % len;
        }
        fadeTail(out, 0.04);
        return out;
    }
    // Low frame drum
    function boom(dur = 0.9, f0 = 120, f1 = 48) {
        const out = new Float32Array(Math.floor(dur * SR));
        let ph = 0, lp = 0;
        for (let i = 0; i < out.length; i++) {
            const t = i / SR;
            ph += 2 * Math.PI * (f1 + (f0 - f1) * Math.exp(-t / 0.045)) / SR;
            lp += 0.08 * (rand() - lp);
            out[i] = Math.sin(ph) * Math.exp(-t / 0.3) + lp * Math.exp(-t / 0.02) * 0.8;
        }
        fadeTail(out, 0.05);
        return out;
    }
    // Rim of the drum
    function tak(dur = 0.2) {
        const out = new Float32Array(Math.floor(dur * SR));
        let lp = 0, lp2 = 0, ph = 0;
        for (let i = 0; i < out.length; i++) {
            const t = i / SR;
            lp += 0.35 * (rand() - lp);
            lp2 += 0.05 * (lp - lp2);
            ph += 2 * Math.PI * 240 / SR;
            out[i] = ((lp - lp2) * 1.6 + Math.sin(ph) * 0.5) * Math.exp(-t / 0.045);
        }
        return out;
    }
    function shaker(dur = 0.1) {
        const out = new Float32Array(Math.floor(dur * SR));
        let lp = 0;
        for (let i = 0; i < out.length; i++) {
            const x = rand();
            lp += 0.3 * (x - lp);
            out[i] = (x - lp) * Math.exp(-i / SR / 0.02);
        }
        return out;
    }
    // Rising noise into a scene change, and a soft cymbal
    function swell(len = 0.6) {
        const out = new Float32Array(Math.floor(len * SR));
        let lp = 0;
        for (let i = 0; i < out.length; i++) {
            const x = rand();
            lp += 0.2 * (x - lp);
            out[i] = (x - lp) * Math.pow(i / out.length, 2.5);
        }
        fadeTail(out, 0.02);
        return out;
    }
    function crash(dur = 2.2) {
        const out = new Float32Array(Math.floor(dur * SR));
        let lp = 0;
        for (let i = 0; i < out.length; i++) {
            const x = rand();
            lp += 0.15 * (x - lp);
            out[i] = (x - lp) * Math.exp(-i / SR / 0.5);
        }
        return out;
    }
    // Horn: odd-heavy harmonics through a filter that opens as the note starts, with delayed vibrato
    function horn(m, dur, { bright = 0.1 } = {}) {
        const f = mtof(m), out = new Float32Array(Math.floor((dur + 0.3) * SR));
        let ph = 0, lp = 0, lp2 = 0;
        for (let i = 0; i < out.length; i++) {
            const t = i / SR;
            ph += 2 * Math.PI * f * (1 + 0.004 * Math.sin(2 * Math.PI * 5.2 * t) * Math.min(1, t / 0.4)) / SR;
            let s = 0;
            for (let k = 1; k <= 10; k++) s += Math.sin(k * ph) / k * (k % 2 ? 1 : 0.6);
            const env = Math.min(1, t / 0.07) * (t < dur ? 1 : Math.exp(-(t - dur) / 0.08));
            const c = bright + 0.08 * Math.min(1, t / 0.12);
            lp += c * (s - lp);
            lp2 += c * (lp - lp2);
            out[i] = lp2 * env * 0.5;
        }
        return out;
    }
    // Soft string pad: detuned saws, filtered warm
    function pad(ms, dur, { att = 0.5, rel = 0.8 } = {}) {
        const voices = [];
        for (const m of ms) for (const d of [-0.08, 0, 0.08]) voices.push({ f: mtof(m) * Math.pow(2, d / 12), p: (rand() + 1) / 2 });
        const out = new Float32Array(Math.floor((dur + rel) * SR));
        let lp = 0, lp2 = 0;
        for (let i = 0; i < out.length; i++) {
            const t = i / SR;
            let s = 0;
            for (const v of voices) { v.p += v.f / SR; v.p -= Math.floor(v.p); s += 2 * v.p - 1; }
            lp += 0.06 * (s - lp);
            lp2 += 0.06 * (lp - lp2);
            const env = Math.min(1, t / att) * (t < dur ? 1 : Math.exp(-(t - dur) / (rel / 3)));
            out[i] = lp2 * env / voices.length * 2;
        }
        return out;
    }

    // ---- The piece
    const grooveStart = cuts[0], end = cuts[cuts.length - 1];
    const bars = Math.max(4, Math.round((end - grooveStart) / 2.5));
    const bar = (end - grooveStart) / bars, beat = bar / 4;
    const at = (b, bt = 0) => grooveStart + b * bar + bt * beat;
    const CHORDS = [[50, 53, 57], [48, 52, 55], [46, 50, 53], [48, 52, 55]];   // Dm C Bb C
    // The tune, 4 bars each: [note, start beat, beats]
    const TUNE_A = [[69, 0, 1.5], [65, 1.5, 0.5], [62, 2, 1], [64, 3, 1], [67, 4, 1.5], [64, 5.5, 0.5], [60, 6, 1], [64, 7, 1],
        [65, 8, 1.5], [67, 9.5, 0.5], [69, 10, 1], [70, 11, 1], [69, 12, 1], [67, 13, 1], [64, 14, 2]];
    const TUNE_B = [[74, 0, 1.5], [72, 1.5, 0.5], [69, 2, 2], [67, 4, 1], [69, 5, 0.5], [67, 5.5, 0.5], [64, 6, 2],
        [65, 8, 1.5], [64, 9.5, 0.5], [62, 10, 1], [65, 11, 1], [64, 12, 1], [67, 13, 1], [69, 14, 2]];

    // Title card: a drum, a pad swelling in and a horn fanfare
    put(boom(1.6, 90, 40), 0.05, 0.95, 0, 0.35);
    put(pad([50, 57, 62], grooveStart + bar * 0.5, { att: 1.2, rel: 1.5 }), 0, 0.5, 0, 0.6);
    for (const [m, t, d] of [[62, 0.32, 0.4], [69, 0.8, 0.34], [74, 1.22, 1.5]]) put(horn(m, d), t, 0.5, 0.15, 0.5);
    put(tak(), grooveStart - beat, 0.25, 0, 0.2);
    put(tak(), grooveStart - beat / 2, 0.32, 0, 0.2);

    for (let b = 0; b < bars; b++) {
        const [r, th, f] = CHORDS[b % 4];
        const full = b >= 4, last = b === bars - 1;
        // Bass string on beats 1 and 3
        put(pluck(r - 12, bar * 0.55, { decay: 0.998, tone: 0.3 }), at(b, 0), 0.55, 0, 0.12);
        put(pluck(r - 12, bar * 0.5, { decay: 0.998, tone: 0.3 }), at(b, 2), 0.4, 0, 0.12);
        // Lute in eighths
        [r, f, r + 12, th + 12, f + 12, r + 12, th + 12, f].forEach((m, k) =>
            put(pluck(m, 1.4, { decay: 0.995, tone: 0.55 }), at(b, k / 2), (k === 0 ? 0.27 : 0.21) * (full ? 1 : 0.8), -0.35, 0.35));
        // Drums
        put(boom(), at(b, 0), 0.75, 0, 0.2);
        if (!last) put(boom(), at(b, 2), 0.55, 0, 0.2);
        if (full && b % 2 && !last) put(boom(0.6, 140, 60), at(b, 3.5), 0.35, 0, 0.2);
        if (last) {
            [[2, 0.3], [2.5, 0.35], [3, 0.4], [3.25, 0.42], [3.5, 0.48], [3.75, 0.55]].forEach(([bt, g]) => put(tak(), at(b, bt), g, 0, 0.2));
        } else {
            put(tak(), at(b, 1), 0.33, 0, 0.2);
            put(tak(), at(b, 3), 0.33, 0, 0.2);
        }
        if (full) for (let k = 0; k < 8; k++) put(shaker(), at(b, k / 2), k % 2 ? 0.11 : 0.07, 0.45, 0.1);
        // Pad under the tune
        if (full) put(pad([r, th, f], bar, { att: 0.3, rel: 0.6 }), at(b), 0.2, 0, 0.6);
        // The tune from bar 5, in 4-bar phrases: A B A B A..., with a third under it from the third phrase
        if (full && !last) {
            const phrase = Math.floor((b - 4) / 4), j = (b - 4) % 4, tune = phrase % 2 ? TUNE_B : TUNE_A;
            for (const [m, s, d] of tune) {
                if (s < j * 4 || s >= j * 4 + 4) continue;
                const t = at(b, s - j * 4), len = d * beat * 0.95;
                put(horn(m, len), t, 0.42, 0.2, 0.45);
                if (phrase >= 2) put(horn(scaleStep(m, -2), len, { bright: 0.07 }), t, 0.2, -0.15, 0.45);
            }
        }
    }
    // Into each scene change
    for (const c of cuts.slice(1, -1)) put(swell(), c - 0.6, 0.1, 0, 0.5);

    // End card: a big drum, a cymbal, a strummed D minor chord, horns and the pad, fading out with the video
    const tail = Math.max(1, total - end);
    put(boom(2.0, 95, 38), end, 1.0, 0, 0.4);
    put(crash(), end, 0.18, 0, 0.6);
    [38, 50, 57, 62, 65, 69].forEach((m, k) => put(pluck(m, tail, { decay: 0.998, tone: 0.5 }), end + k * 0.025, k ? 0.26 : 0.5, -0.2, 0.4));
    put(pad([50, 57, 62, 65], tail, { att: 0.05, rel: 0.5 }), end, 0.35, 0, 0.6);
    put(horn(62, tail - 0.8), end, 0.3, -0.1, 0.5);
    put(horn(69, tail - 0.8), end, 0.26, 0.1, 0.5);
    put(horn(74, tail - 0.8), end + 0.05, 0.36, 0.2, 0.5);

    // ---- Reverb (Freeverb-style combs and allpasses) on the send, then the mix
    function verb(inp, spread) {
        const out = new Float32Array(inp.length);
        for (const d of [1116, 1188, 1277, 1356, 1422, 1491]) {
            const len = d + spread, buf = new Float32Array(len);
            let idx = 0, store = 0;
            for (let i = 0; i < inp.length; i++) {
                const y = buf[idx];
                store = y * 0.7 + store * 0.3;
                buf[idx] = inp[i] * 0.03 + store * 0.84;
                idx = (idx + 1) % len;
                out[i] += y;
            }
        }
        for (const d of [556, 441, 341, 225]) {
            const len = d + spread, buf = new Float32Array(len);
            let idx = 0;
            for (let i = 0; i < out.length; i++) {
                const b = buf[idx], x = out[i];
                out[i] = b - x;
                buf[idx] = x + b * 0.5;
                idx = (idx + 1) % len;
            }
        }
        return out;
    }
    const WL = verb(SL, 0), WR = verb(SRb, 23);
    // A 35 Hz high-pass (biquad): the plucks and drum noise leave energy below hearing that only costs loudness
    function highpass(x, fc = 35) {
        const w = 2 * Math.PI * fc / SR, al = Math.sin(w) / Math.SQRT2, c = Math.cos(w), a0 = 1 + al;
        const b0 = (1 + c) / 2 / a0, b1 = -(1 + c) / a0, b2 = b0, a1 = -2 * c / a0, a2 = (1 - al) / a0;
        let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
        for (let i = 0; i < x.length; i++) {
            const y = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
            x2 = x1; x1 = x[i]; y2 = y1; y1 = y;
            x[i] = y;
        }
    }
    const fadeIn = Math.round(0.02 * SR), fadeOut = Math.round(0.9 * SR);
    for (let i = 0; i < N; i++) { L[i] += WL[i] * 1.6; R[i] += WR[i] * 1.6; }
    highpass(L);
    highpass(R);
    let sum = 0;
    for (let i = 0; i < N; i++) {
        let g = 1;
        if (i < fadeIn) g = i / fadeIn;
        if (i > N - fadeOut) g = Math.max(0, (N - i) / fadeOut);
        L[i] *= g;
        R[i] *= g;
        sum += L[i] * L[i] + R[i] * R[i];
    }
    // About -18 dBFS RMS, with a soft limit on the peaks
    const scale = 0.125 / Math.sqrt(sum / (2 * N) || 1);
    const pcm = Buffer.alloc(N * 4);
    let peak = 0;
    for (let i = 0; i < N; i++) {
        const l = 0.95 * Math.tanh(L[i] * scale / 0.95), r = 0.95 * Math.tanh(R[i] * scale / 0.95);
        peak = Math.max(peak, Math.abs(l), Math.abs(r));
        pcm.writeInt16LE(Math.round(l * 32767), i * 4);
        pcm.writeInt16LE(Math.round(r * 32767), i * 4 + 2);
    }
    const head = Buffer.alloc(44);
    head.write('RIFF', 0); head.writeUInt32LE(36 + pcm.length, 4); head.write('WAVE', 8);
    head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(2, 22);
    head.writeUInt32LE(SR, 24); head.writeUInt32LE(SR * 4, 28); head.writeUInt16LE(4, 32); head.writeUInt16LE(16, 34);
    head.write('data', 36); head.writeUInt32LE(pcm.length, 40);
    fs.writeFileSync(file, Buffer.concat([head, pcm]));
    return { bars, bpm: 60 / beat, peak };
}

module.exports = { writeMusic };
