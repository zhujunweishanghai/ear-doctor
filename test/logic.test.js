#!/usr/bin/env node
/**
 * 纯逻辑自检：直接从 index.html 里抽出常量与函数来跑，避免维护两份实现。
 * 运行： node test/logic.test.js
 */
"use strict";
const fs = require("fs");
const path = require("path");
const src = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

function grabFn(name) {
  const start = src.indexOf(name);
  if (start < 0) throw new Error("未找到 " + name);
  let i = src.indexOf("{", start), depth = 0, j = i;
  for (; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}") { depth--; if (depth === 0) { j++; break; } }
  }
  return src.slice(start, j);
}
function grabVar(name) {
  const i = src.indexOf("var " + name);
  if (i < 0) throw new Error("未找到 var " + name);
  const j = src.indexOf(";", i);
  return src.slice(i, j + 1);
}

const parts = [
  grabVar("TOP_BY_LINK"), grabVar("FLOOR"), grabVar("ST_PER_SEC"), grabVar("TRIALS"),
  grabVar("REACTION"), grabVar("AGE_CURVE"),
  grabFn("function fmtK"), grabFn("function posPct"), grabFn("function clamp"),
  grabFn("function median"), grabFn("function estimateAge"), grabFn("function semitones"),
  grabFn("function ageBand"), grabFn("function tier"), grabFn("function sweepFreq")
].join("\n");

const M = new Function(parts +
  "; return {TOP_BY_LINK,FLOOR,ST_PER_SEC,TRIALS,REACTION,AGE_CURVE,fmtK,posPct,clamp,median,estimateAge,semitones,ageBand,tier,sweepFreq};")();

const bandSrc = grabFn("function bandFor");
const makeBandFor = new Function("S", "top", "median", "FLOOR",
  "var bandFor = " + bandSrc + "; return bandFor;");

let fail = 0;
const ok = (cond, msg) => {
  if (!cond) fail++;
  console.log((cond ? "  \u2713 " : "  \u2717 ") + msg);
};

console.log("\n[扫频参数]");
ok(M.TOP_BY_LINK.wired === 20000 && M.TOP_BY_LINK.bt === 16000, "起扫点：有线 20 kHz / 蓝牙 16 kHz");
ok(M.FLOOR === 4000, "终止点 4 kHz");
ok(M.TRIALS >= 3, "每耳至少 3 次取中位数（当前 " + M.TRIALS + "）");
ok(M.ST_PER_SEC > 0.8 && M.ST_PER_SEC < 3, "滑音速率 " + M.ST_PER_SEC + " 半音/秒（在合理区间）");
ok(M.REACTION.bt > M.REACTION.wired, "蓝牙反应补偿更宽（" + M.REACTION.bt + "s > " + M.REACTION.wired + "s）");

console.log("\n[连续滑音]");
const sweepDur = 12 * Math.log2(20000 / 4000) / M.ST_PER_SEC;
ok(sweepDur > 10 && sweepDur < 30, "20k → 4k 用时 " + sweepDur.toFixed(1) + " s（可接受）");

const node = { f0: 20000, f1: 4000, dur: sweepDur };
ok(Math.abs(M.sweepFreq(node, 0) - 20000) < 1, "t=0 时为 20 kHz");
ok(Math.abs(M.sweepFreq(node, sweepDur) - 4000) < 1, "t=结束 时为 4 kHz");
ok(Math.abs(M.sweepFreq(node, sweepDur * 2) - 4000) < 1, "超出时长自动钳制");

let mono = true, prevF = Infinity;
for (let t = 0; t <= sweepDur; t += 0.1) {
  const f = M.sweepFreq(node, t);
  if (f > prevF + 1e-6) mono = false;
  prevF = f;
}
ok(mono, "全程严格单调下行");

// 指数扫频：等时间间隔 = 等半音间隔
const a = M.sweepFreq(node, sweepDur * 0.30), b = M.sweepFreq(node, sweepDur * 0.40);
ok(Math.abs(M.semitones(a, b) - M.ST_PER_SEC * sweepDur * 0.10) < 0.01,
  "等时间间隔滑过的半音数恒定（" + M.ST_PER_SEC + " st/s）");

console.log("\n[反应时间补偿]");
function simulate(T, link, realRT) {
  const top = M.TOP_BY_LINK[link];
  const dur = 12 * Math.log2(top / M.FLOOR) / M.ST_PER_SEC;
  const n = { f0: top, f1: M.FLOOR, dur: dur };
  if (T >= top) return top;
  const tCross = dur * Math.log(top / T) / Math.log(top / M.FLOOR);
  const tPress = tCross + realRT;
  const fAtPress = M.sweepFreq(n, tPress);
  return Math.min(top, fAtPress * Math.pow(2, (M.ST_PER_SEC * M.REACTION[link]) / 12));
}
for (const T of [8000, 12000, 15000, 17500]) {
  const got = simulate(T, "wired", M.REACTION.wired);
  const err = Math.abs(got - T) / T * 100;
  ok(err < 1, `真实阈值 ${T} Hz → 补正后 ${Math.round(got)} Hz（误差 ${err.toFixed(2)}%）`);
}
// 反应时间因人而异，看鲁棒性。补偿值取 0.55 s，覆盖多数人的阈值判断延迟。
let worst = 0, worstRt = 0;
for (const rt of [0.25, 0.35, 0.45, 0.55, 0.70, 0.85]) {
  const got = simulate(12000, "wired", rt);
  const e = Math.abs(got - 12000) / 12000 * 100;
  if (e > worst) { worst = e; worstRt = rt; }
}
ok(worst < 2.1, `反应时间在 0.25–0.85 s 之间波动时，最大误差 ${worst.toFixed(2)}%（@${worstRt}s，< 2.1%）`);

console.log("\n[自适应收窄]");
const bandFor = (trial, retry, trials, link) => makeBandFor(
  { trial, retry, trials }, () => M.TOP_BY_LINK[link], M.median, M.FLOOR
)();
{
  const [f0, f1] = bandFor(1, 0, [], "wired");
  ok(f0 === 20000 && f1 === 4000, "第 1 次：全带宽 20k → 4k");
  const [g0, g1] = bandFor(2, 0, [12000, 12100], "wired");
  ok(g0 < 20000 && g0 / g1 < 1.7 && g0 / g1 > 1.4,
    `第 2 次：围绕估计值收窄到 ±4 st（${(g0/1000).toFixed(1)}k → ${(g1/1000).toFixed(1)}k）`);
  const [h0, h1] = bandFor(2, 1, [12000, 12100], "wired");
  ok(h0 === 20000 && h1 === 4000, "上一轮无响应时回退到全带宽");
}

console.log("\n[中位数]");
ok(M.median([3, 1, 2]) === 2, "奇数个取中间值");
ok(M.median([4, 1, 3, 2]) === 2.5, "偶数个取中间两数均值");
ok(M.median([]) === 0, "空数组返回 0");

console.log("\n[耳龄换算]");
ok(M.estimateAge(17500) === 18, "17.5 kHz → 18 岁");
ok(M.estimateAge(16000) === 30, "16.0 kHz → 30 岁");
ok(M.estimateAge(9000) === 70, "9.0 kHz → 70 岁");
ok(Math.abs(M.semitones(14000, 12000) - 2.667) < 0.01, "14k 与 12k ≈ 2.67 半音");
ok(M.ageBand(35) === "30–39 岁" && M.tier(35) === "处于人群参考区间", "年龄段与结论分级");

console.log(fail ? `\n${fail} 项失败\n` : "\n全部通过\n");
process.exit(fail ? 1 : 0);
