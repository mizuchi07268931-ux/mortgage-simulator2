"use client";

import React, { useMemo, useState } from "react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
  ReferenceLine,
  Legend,
} from "recharts";
import {
  Calculator,
  Sparkles,
  TrendingUp,
  Shield,
  SlidersHorizontal,
  BadgeJapaneseYen,
  ClipboardCopy,
  Plus,
  Trash2,
} from "lucide-react";

/**
 * Mortgage Break-even Simulator "Mizuchi Edition"
 *
 * 目的：日本の「固定 vs 変動」の損益分岐点を“月次”で可視化。
 * - 5年ルール（返済額の見直しは原則5年ごと）
 * - 125%ルール（見直し時に返済額の上昇は最大125%まで）
 * - 金利上昇シナリオ（任意の年に、任意の上昇幅を複数段で設定）
 * - 住宅ローン控除（簡易モデル：残高×0.7%×13年、上限・実効率を任意）
 * - 総支払（控除後の実質負担）で比較し、損益分岐点・限界金利を算出
 *
 * ⚠️注意（YouTube用の分かりやすさ優先）：
 * - 実際の変動金利は「半年ごとに金利見直し」「返済額は5年ごとに改定」など銀行により細部が異なります。
 * - 住宅ローン控除は上限や対象住宅区分、所得税・住民税の上限など条件が複雑です。
 *   本アプリは “残高×控除率” をベースにした簡易モデルです（上限と実効率で調整できます）。
 */

// --------- small utils ---------

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

function cn(...classes: Array<string | false | undefined | null>) {
  return classes.filter(Boolean).join(" ");
}

function formatJPY(n: number) {
  if (!Number.isFinite(n)) return "-";
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  return sign + "¥" + Math.round(abs).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatMan(n: number) {
  // chart axis: display in 万円
  if (!Number.isFinite(n)) return "-";
  return `${(n / 10000).toFixed(0)}万`;
}

function formatPct(n: number, digits = 2) {
  if (!Number.isFinite(n)) return "-";
  return `${n.toFixed(digits)}%`;
}

function calcAnnuityPayment(principal: number, monthlyRate: number, months: number) {
  // standard annuity payment.
  if (months <= 0) return 0;
  if (Math.abs(monthlyRate) < 1e-12) return principal / months;
  const r = monthlyRate;
  const denom = 1 - Math.pow(1 + r, -months);
  if (Math.abs(denom) < 1e-12) return principal / months;
  return (principal * r) / denom;
}

type RateStep = { afterYear: number; deltaPct: number }; // year >= 0, delta can be +/-

type SimParams = {
  principal: number;
  termYears: number;
  fixedRatePct: number;
  varBaseRatePct: number;
  varRateReviewMonths: number; // rate itself can change this often (for realism); payment may not.
  fiveYearRule: boolean;
  rule125: boolean;
  steps: RateStep[];
  taxEnabled: boolean;
  taxRatePct: number; // e.g. 0.7
  taxYears: number; // e.g. 13
  taxAnnualCapJPY: number; // 0 means no cap
  taxEffectiveRatio: number; // 0..1 (所得税/住民税の上限などで満額控除できない場合の調整)
};

type MonthlyRow = {
  m: number; // 1..N
  y: number; // 1..termYears
  moY: number; // 1..12
  ratePct: number;
  payment: number;
  interest: number;
  principalPaid: number;
  balance: number;
  taxCreditYearEnd: number; // credited at year-end (lump, for display)
  taxCreditCum: number;
  cumCostNet: number; // payments - tax credits (+ balloon at end if any)
};

type SimResult = {
  monthly: MonthlyRow[];
  totalPaid: number; // including balloon
  totalInterest: number;
  totalTaxCredit: number;
  balloon: number;
  netCost: number; // totalPaid - totalTaxCredit
};

/**
 * 変動金利の月次金利を返す。
 * - steps: 「○年後に +△%」を複数段で合算（年数は開始からの経過年）
 * - varRateReviewMonths: 半年見直しっぽい粒度に丸める（例：6ヶ月）
 */
function getVariableAnnualRatePct(
  monthIndex: number,
  basePct: number,
  steps: RateStep[],
  varRateReviewMonths: number
) {
  const reviewBlock = Math.floor((monthIndex - 1) / varRateReviewMonths); // 0-based
  const reviewedMonth = reviewBlock * varRateReviewMonths + 1;
  const yearsElapsed = (reviewedMonth - 1) / 12;

  let delta = 0;
  for (const s of steps) {
    if (yearsElapsed >= s.afterYear) delta += s.deltaPct;
  }
  return basePct + delta;
}

/**
 * 住宅ローン控除（簡易）：年末残高 × taxRatePct（例:0.7%）
 * - taxAnnualCapJPY: 年間上限（0なら上限なし）
 * - taxEffectiveRatio: 0..1（所得税等の上限で満額取れない想定の調整）
 */
function calcAnnualTaxCredit(balanceAtYearEnd: number, taxRatePct: number, taxAnnualCapJPY: number, ratio: number) {
  const base = Math.max(0, balanceAtYearEnd);
  let credit = base * (taxRatePct / 100);
  if (taxAnnualCapJPY > 0) credit = Math.min(credit, taxAnnualCapJPY);
  credit *= clamp(ratio, 0, 1);
  return credit;
}

function simulateFixed(params: SimParams): SimResult {
  const months = Math.max(1, Math.round(params.termYears * 12));
  const annual = params.fixedRatePct;
  const mr = annual / 100 / 12;

  let balance = params.principal;
  const payment0 = calcAnnuityPayment(balance, mr, months);

  let totalInterest = 0;
  let totalPaid = 0;
  let totalTaxCredit = 0;
  let taxCreditCum = 0;
  let cumCostNet = 0;

  const monthly: MonthlyRow[] = [];

  for (let m = 1; m <= months; m++) {
    const y = Math.ceil(m / 12);
    const moY = ((m - 1) % 12) + 1;

    const ratePct = annual;
    const interest = balance > 0 ? balance * mr : 0;

    // 期中で完済してしまうケースへの対応（最後の支払いを調整）
    const scheduledPayment = payment0;
    const payoff = balance + interest;
    const payment = balance > 0 ? Math.min(scheduledPayment, payoff) : 0;

    const principalPaid = payment - interest;
    balance = Math.max(0, balance - principalPaid);

    totalInterest += interest;
    totalPaid += payment;
    cumCostNet += payment;

    let taxCreditYearEnd = 0;
    if (params.taxEnabled && moY === 12 && y <= params.taxYears) {
      taxCreditYearEnd = calcAnnualTaxCredit(balance, params.taxRatePct, params.taxAnnualCapJPY, params.taxEffectiveRatio);
      totalTaxCredit += taxCreditYearEnd;
      taxCreditCum += taxCreditYearEnd;
      cumCostNet -= taxCreditYearEnd;
    }

    monthly.push({
      m,
      y,
      moY,
      ratePct,
      payment,
      interest,
      principalPaid,
      balance,
      taxCreditYearEnd,
      taxCreditCum,
      cumCostNet,
    });
  }

  return {
    monthly,
    totalPaid,
    totalInterest,
    totalTaxCredit,
    balloon: 0,
    netCost: totalPaid - totalTaxCredit,
  };
}

function simulateVariable(params: SimParams, extraDeltaPctEverywhere = 0): SimResult {
  const months = Math.max(1, Math.round(params.termYears * 12));

  let balance = params.principal;

  // 初期金利（シナリオ + extraDelta）
  const annual0 = getVariableAnnualRatePct(1, params.varBaseRatePct + extraDeltaPctEverywhere, params.steps, params.varRateReviewMonths);
  const mr0 = annual0 / 100 / 12;

  // 返済額（毎月の引落額）
  // - 5年ルールがON：返済額は “原則5年固定” なので、最初はこの payment で走る。
  // - 5年ルールがOFF：金利見直しのタイミングで返済額も再計算（教育用途）
  let payment = calcAnnuityPayment(balance, mr0, months);

  // 「125%ルール」の基準になる “直前の返済額”
  let prevPaymentForCap = payment;

  let totalInterest = 0;
  let totalPaid = 0;
  let totalTaxCredit = 0;
  let taxCreditCum = 0;
  let cumCostNet = 0;

  const monthly: MonthlyRow[] = [];

  let balloon = 0;

  // 次回の「返済額」見直し月（5年ルール: 60ヶ月ごと）
  let nextPaymentRecalcMonth = params.fiveYearRule ? 61 : params.varRateReviewMonths + 1;

  // 直近のレビュー金利（5年OFF時の返済額再計算判定に使う）
  let lastReviewedAnnual = annual0;

  for (let m = 1; m <= months; m++) {
    const y = Math.ceil(m / 12);
    const moY = ((m - 1) % 12) + 1;

    // ① 月次の適用金利を決める（半年レビュー粒度に丸める）
    const annual = getVariableAnnualRatePct(m, params.varBaseRatePct + extraDeltaPctEverywhere, params.steps, params.varRateReviewMonths);
    const mr = annual / 100 / 12;

    // ② 返済額（毎月の引落額）を見直すか？
    //    - 5年ルールON：原則5年ごと（61, 121, ...）
    //    - 5年ルールOFF：金利レビューのタイミングで再計算（教育用途）
    const shouldRecalc = m === nextPaymentRecalcMonth;

    if (shouldRecalc) {
      const remainingMonths = months - (m - 1);

      // 現在の残高・現在の金利で「本来あるべき返済額（理論値）」を再計算
      const theoretical = calcAnnuityPayment(balance, mr, remainingMonths);

      // ===== ここが 125%ルールのコア =====
      // 125%ルールとは：
      //   返済額の見直し（通常は5年ごと）の際に、
      //   “前回の返済額”から最大 125% までしか増やさない（急な家計負担の悪化を抑える）
      //
      // 重要ポイント：
      //   金利は途中で上がっていても、返済額は5年間ほぼ固定。
      //   その結果、利息が返済額を上回ると「元本が減らない / 逆に増える（未払利息相当）」
      //   という現象が起きうる。
      //   本シミュレーションでは、支払い不足分は “元本に上乗せされる” 形で表現している。
      let nextPayment = theoretical;
      if (params.rule125) {
        const cap = prevPaymentForCap * 1.25;
        nextPayment = Math.min(theoretical, cap);
      }

      // 金利が下がった場合、返済額が減るケースもあり得るため、下限は設けない（一般的な運用を想定）
      payment = nextPayment;
      prevPaymentForCap = payment;

      // 次の見直し月を更新
      nextPaymentRecalcMonth = params.fiveYearRule ? m + 60 : m + params.varRateReviewMonths;
    }

    // 5年ルールOFFの場合は、金利がレビュー更新された瞬間に “返済額も追随” する挙動にする
    if (!params.fiveYearRule) {
      const changed = Math.abs(annual - lastReviewedAnnual) > 1e-12;
      if (changed && m !== 1) {
        const remainingMonths = months - (m - 1);
        const theoretical = calcAnnuityPayment(balance, mr, remainingMonths);
        payment = params.rule125 ? Math.min(theoretical, prevPaymentForCap * 1.25) : theoretical;
        prevPaymentForCap = payment;
        lastReviewedAnnual = annual;
      }
    }

    // ③ 月次の利息・返済を反映
    const interest = balance > 0 ? balance * mr : 0;

    // 期中完済の調整
    const payoff = balance + interest;
    const actualPayment = balance > 0 ? Math.min(payment, payoff) : 0;

    const principalPaid = actualPayment - interest;

    // principalPaid がマイナスなら「利息すら払い切れていない」状態。
    // この場合、未払相当分が残高に加算され、元本が増える（負の償却 / ネガティブ・アモチ）
    balance = Math.max(0, balance - principalPaid);

    totalInterest += interest;
    totalPaid += actualPayment;
    cumCostNet += actualPayment;

    let taxCreditYearEnd = 0;
    if (params.taxEnabled && moY === 12 && y <= params.taxYears) {
      taxCreditYearEnd = calcAnnualTaxCredit(balance, params.taxRatePct, params.taxAnnualCapJPY, params.taxEffectiveRatio);
      totalTaxCredit += taxCreditYearEnd;
      taxCreditCum += taxCreditYearEnd;
      cumCostNet -= taxCreditYearEnd;
    }

    monthly.push({
      m,
      y,
      moY,
      ratePct: annual,
      payment: actualPayment,
      interest,
      principalPaid,
      balance,
      taxCreditYearEnd,
      taxCreditCum,
      cumCostNet,
    });
  }

  // ④ 期限到来時に残高が残っていれば、最後に一括返済（バルーン）として加算
  if (balance > 1) {
    balloon = balance;
    totalPaid += balloon;
    cumCostNet += balloon;

    // 最終行にも反映しておく（グラフは期限までの累積なので、最終点にだけ“跳ねる”のを避けたい場合は別設計）
    // ここでは YouTube用に“現実の痛み”を見せるため、最終点に反映させる。
    const last = monthly[monthly.length - 1];
    last.cumCostNet += balloon;
    last.balance = 0;

    balance = 0;
  }

  return {
    monthly,
    totalPaid,
    totalInterest,
    totalTaxCredit,
    balloon,
    netCost: totalPaid - totalTaxCredit,
  };
}

type BreakEven = { month: number; approxLabel: string } | null;

function findBreakEven(merged: Array<{ m: number; diff: number }>): BreakEven {
  // diff = varNetCum - fixedNetCum
  if (merged.length < 2) return null;
  const first = merged[0].diff;
  let min = first;
  let max = first;
  for (const r of merged) {
    min = Math.min(min, r.diff);
    max = Math.max(max, r.diff);
  }
  if (min > 0 || max < 0) return null; // never crosses

  for (let i = 1; i < merged.length; i++) {
    const a = merged[i - 1];
    const b = merged[i];
    if ((a.diff <= 0 && b.diff >= 0) || (a.diff >= 0 && b.diff <= 0)) {
      const month = b.m;
      const y = Math.ceil(month / 12);
      const mo = ((month - 1) % 12) + 1;
      return { month, approxLabel: `${y}年目 ${mo}ヶ月目` };
    }
  }
  return null;
}

function solveMaxDeltaPct(
  params: SimParams,
  fixedNetCost: number,
  searchLo = -10,
  searchHi = 10
): { status: "bounded" | "alwaysBetter" | "alwaysWorse"; deltaPct?: number } {
  // f(delta) = varNetCost(delta) - fixedNetCost. Want f = 0.
  const f = (d: number) => simulateVariable(params, d).netCost - fixedNetCost;

  const flo = f(searchLo);
  const fhi = f(searchHi);

  // 変動が常に不利（どれだけ金利を下げても固定に勝てない）
  if (flo > 0 && fhi > 0) return { status: "alwaysWorse" };

  // 変動が常に有利（かなり上げても固定に勝てる）
  if (flo < 0 && fhi < 0) return { status: "alwaysBetter", deltaPct: searchHi };

  // flo <= 0 <= fhi が基本形（単調増加を想定）
  let lo = searchLo;
  let hi = searchHi;

  // 向きを整える
  if (flo > 0 && fhi < 0) {
    // もし逆なら入れ替え（念のため）
    lo = searchHi;
    hi = searchLo;
  }

  for (let iter = 0; iter < 40; iter++) {
    const mid = (lo + hi) / 2;
    const fmid = f(mid);
    if (fmid === 0) {
      lo = hi = mid;
      break;
    }
    // f は delta が上がるほど増える想定
    if (fmid <= 0) lo = mid;
    else hi = mid;
  }

  return { status: "bounded", deltaPct: lo };
}

// --------- UI mini components (shadcn-like vibe) ---------

function Card({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <div
      className={cn(
        "rounded-2xl border border-white/10 bg-white/5 shadow-[0_10px_30px_-15px_rgba(0,0,0,0.6)] backdrop-blur",
        className
      )}
    >
      {children}
    </div>
  );
}

function CardHeader({ title, subtitle, icon }: { title: string; subtitle?: string; icon?: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 p-5 pb-3">
      {icon ? (
        <div className="mt-0.5 rounded-xl border border-white/10 bg-white/5 p-2 text-white/80">{icon}</div>
      ) : null}
      <div className="min-w-0">
        <div className="text-sm font-semibold tracking-wide text-white/90">{title}</div>
        {subtitle ? <div className="mt-1 text-xs leading-relaxed text-white/60">{subtitle}</div> : null}
      </div>
    </div>
  );
}

function CardBody({ className, children }: { className?: string; children: React.ReactNode }) {
  return <div className={cn("px-5 pb-5", className)}>{children}</div>;
}

function Label({ children }: { children: React.ReactNode }) {
  return <div className="text-xs font-medium text-white/70">{children}</div>;
}

function NumberInput({
  value,
  onChange,
  step = 1,
  min,
  max,
  suffix,
}: {
  value: number;
  onChange: (v: number) => void;
  step?: number;
  min?: number;
  max?: number;
  suffix?: string;
}) {
  return (
    <div className="flex items-center gap-2">
      <input
        type="number"
        value={Number.isFinite(value) ? value : 0}
        step={step}
        min={min}
        max={max}
        onChange={(e) => {
          const v = Number(e.target.value);
          onChange(Number.isFinite(v) ? v : 0);
        }}
        className="w-full rounded-xl border border-white/10 bg-black/20 px-3 py-2 text-sm text-white/90 outline-none ring-0 placeholder:text-white/30 focus:border-white/20"
      />
      {suffix ? <div className="shrink-0 text-xs text-white/50">{suffix}</div> : null}
    </div>
  );
}

function Slider({ value, onChange, min, max, step }: { value: number; onChange: (v: number) => void; min: number; max: number; step: number }) {
  return (
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
      className="h-2 w-full cursor-pointer appearance-none rounded-full bg-white/10 accent-white"
    />
  );
}

function Toggle({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-6 w-11 items-center rounded-full border border-white/10 transition",
        checked ? "bg-white/20" : "bg-black/20"
      )}
      aria-pressed={checked}
    >
      <span
        className={cn(
          "inline-block h-5 w-5 translate-x-0.5 rounded-full bg-white/80 shadow transition",
          checked ? "translate-x-5" : "translate-x-0.5"
        )}
      />
    </button>
  );
}

function Pill({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] text-white/70", className)}>
      {children}
    </span>
  );
}

function Divider() {
  return <div className="my-4 h-px w-full bg-white/10" />;
}

function KeyValue({ label, value, accent }: { label: string; value: React.ReactNode; accent?: "gold" | "cyan" | "neutral" }) {
  const cls =
    accent === "gold"
      ? "text-amber-300"
      : accent === "cyan"
      ? "text-cyan-300"
      : "text-white/90";
  return (
    <div className="rounded-xl border border-white/10 bg-black/20 p-3">
      <div className="text-[11px] text-white/55">{label}</div>
      <div className={cn("mt-1 text-sm font-semibold tracking-wide", cls)}>{value}</div>
    </div>
  );
}

// --------- main page ---------

export default function Page() {
  // theme colors
  const GOLD = "#D4AF37";
  const CYAN = "#22D3EE";

  // inputs
  const [principal, setPrincipal] = useState(55000000); // 5,500万円
  const [termYears, setTermYears] = useState(35);
  const [fixedRatePct, setFixedRatePct] = useState(1.65);
  const [varBaseRatePct, setVarBaseRatePct] = useState(0.55);

  const [fiveYearRule, setFiveYearRule] = useState(true);
  const [rule125, setRule125] = useState(true);

  const [steps, setSteps] = useState<RateStep[]>([
    { afterYear: 3, deltaPct: 0.5 },
    { afterYear: 8, deltaPct: 1.0 },
  ]);

  const [taxEnabled, setTaxEnabled] = useState(true);
  const [taxRatePct, setTaxRatePct] = useState(0.7);
  const [taxYears, setTaxYears] = useState(13);
  const [taxAnnualCapJPY, setTaxAnnualCapJPY] = useState(0); // 0=capなし（簡易）
  const [taxEffectiveRatio, setTaxEffectiveRatio] = useState(1.0);

  // realism knob
  const [varRateReviewMonths, setVarRateReviewMonths] = useState(6);

  const params: SimParams = useMemo(
    () => ({
      principal,
      termYears,
      fixedRatePct,
      varBaseRatePct,
      varRateReviewMonths,
      fiveYearRule,
      rule125: fiveYearRule ? rule125 : rule125, // fiveYear OFFでも125適用は可能（教育用）
      steps: steps
        .filter((s) => Number.isFinite(s.afterYear) && Number.isFinite(s.deltaPct))
        .sort((a, b) => a.afterYear - b.afterYear),
      taxEnabled,
      taxRatePct,
      taxYears,
      taxAnnualCapJPY,
      taxEffectiveRatio,
    }),
    [
      principal,
      termYears,
      fixedRatePct,
      varBaseRatePct,
      varRateReviewMonths,
      fiveYearRule,
      rule125,
      steps,
      taxEnabled,
      taxRatePct,
      taxYears,
      taxAnnualCapJPY,
      taxEffectiveRatio,
    ]
  );

  const computed = useMemo(() => {
    const fixed = simulateFixed(params);
    const variable = simulateVariable(params, 0);

    const merged = fixed.monthly.map((f, i) => {
      const v = variable.monthly[i];
      const diff = v.cumCostNet - f.cumCostNet;
      return {
        m: f.m,
        label: `Y${f.y} M${f.moY}`,
        fixedCum: f.cumCostNet,
        varCum: v.cumCostNet,
        diff,
        fixedPay: f.payment,
        varPay: v.payment,
        fixedBal: f.balance,
        varBal: v.balance,
        fixedRate: f.ratePct,
        varRate: v.ratePct,
        fixedTaxCum: f.taxCreditCum,
        varTaxCum: v.taxCreditCum,
        fixedInt: f.interest,
        varInt: v.interest,
        fixedPrin: f.principalPaid,
        varPrin: v.principalPaid,
        varNeg: v.principalPaid < 0,
      };
    });

    const be = findBreakEven(merged.map((r) => ({ m: r.m, diff: r.diff })));

    const better = variable.netCost < fixed.netCost ? "variable" : "fixed";
    const delta = Math.abs(variable.netCost - fixed.netCost);

    const limit = solveMaxDeltaPct(params, fixed.netCost, -10, 10);

    // annual summary (year-end points)
    const annual = [] as Array<{
      y: number;
      fixedCum: number;
      varCum: number;
      diff: number;
      fixedBal: number;
      varBal: number;
      fixedTaxCum: number;
      varTaxCum: number;
    }>;
    for (let y = 1; y <= params.termYears; y++) {
      const idx = y * 12 - 1;
      const r = merged[Math.min(idx, merged.length - 1)];
      annual.push({
        y,
        fixedCum: r.fixedCum,
        varCum: r.varCum,
        diff: r.diff,
        fixedBal: r.fixedBal,
        varBal: r.varBal,
        fixedTaxCum: r.fixedTaxCum,
        varTaxCum: r.varTaxCum,
      });
    }

    return { fixed, variable, merged, be, better, delta, limit, annual };
  }, [params]);

  const conclusion = useMemo(() => {
    const { fixed, variable, be, better, delta, limit } = computed;

    const headline =
      better === "variable"
        ? "結論：この条件では、変動の方が“実質負担”は軽い"
        : "結論：この条件では、固定の方が“実質負担”は軽い";

    const sub =
      better === "variable"
        ? `差額はおよそ ${formatJPY(delta)}（控除反映後）`
        : `差額はおよそ ${formatJPY(delta)}（控除反映後）`;

    let beText = "損益分岐点：期間内に逆転なし";
    if (be) {
      beText = `損益分岐点：${be.approxLabel}（グラフ上で強調）`;
    }

    let limitText = "限界値：算出不能（探索範囲内で条件が単調でない可能性）";
    if (limit.status === "alwaysBetter") {
      limitText = "限界値：探索範囲内では、変動はかなり上がっても固定に勝つ";
    } else if (limit.status === "alwaysWorse") {
      limitText = "限界値：探索範囲内では、金利が下がっても変動は固定に勝てない";
    } else if (limit.status === "bounded" && typeof limit.deltaPct === "number") {
      const maxInitial = params.varBaseRatePct + limit.deltaPct;
      limitText = `限界値：変動の“全期間一律上乗せ”が +${limit.deltaPct.toFixed(2)}% までなら固定と同等（初期金利換算 ${maxInitial.toFixed(2)}%）`;
    }

    return {
      headline,
      sub,
      beText,
      limitText,
      fixedNet: fixed.netCost,
      varNet: variable.netCost,
      fixedPaid: fixed.totalPaid,
      varPaid: variable.totalPaid,
      fixedTax: fixed.totalTaxCredit,
      varTax: variable.totalTaxCredit,
      fixedInterest: fixed.totalInterest,
      varInterest: variable.totalInterest,
      varBalloon: variable.balloon,
    };
  }, [computed, params.varBaseRatePct]);

  async function copyCSV() {
    const header = [
      "month",
      "label",
      "fixed_cum_net",
      "var_cum_net",
      "diff(var-fixed)",
      "fixed_payment",
      "var_payment",
      "fixed_rate_pct",
      "var_rate_pct",
      "fixed_balance",
      "var_balance",
      "fixed_tax_cum",
      "var_tax_cum",
    ].join(",");

    const rows = computed.merged.map((r) =>
      [
        r.m,
        r.label,
        Math.round(r.fixedCum),
        Math.round(r.varCum),
        Math.round(r.diff),
        Math.round(r.fixedPay),
        Math.round(r.varPay),
        r.fixedRate.toFixed(4),
        r.varRate.toFixed(4),
        Math.round(r.fixedBal),
        Math.round(r.varBal),
        Math.round(r.fixedTaxCum),
        Math.round(r.varTaxCum),
      ].join(",")
    );

    const csv = [header, ...rows].join("\n");
    await navigator.clipboard.writeText(csv);
  }


  const fiveYearMarks = useMemo(() => {
    const arr: number[] = [];
    for (let y = 5; y < termYears; y += 5) arr.push(y * 12);
    return arr;
  }, [termYears]);

  // --------- render ---------

  return (
    <div className="min-h-screen bg-[#070B14] text-white">
      {/* subtle background glow */}
      <div className="pointer-events-none fixed inset-0 opacity-80">
        <div className="absolute -left-40 top-10 h-96 w-96 rounded-full bg-cyan-500/10 blur-3xl" />
        <div className="absolute right-0 top-0 h-[520px] w-[520px] rounded-full bg-amber-400/10 blur-3xl" />
        <div className="absolute bottom-0 left-1/3 h-[520px] w-[520px] rounded-full bg-indigo-500/10 blur-3xl" />
      </div>

      <div className="relative mx-auto max-w-[1400px] px-4 py-8">
        <div className="flex flex-col items-start justify-between gap-3 md:flex-row md:items-end">
          <div>
            <div className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-3 py-1 text-xs text-white/70">
              <Sparkles className="h-4 w-4" />
              Mortgage Break-even Simulator <span className="text-white/40">/</span> <span className="text-white/90">Mizuchi Edition</span>
            </div>
            <h1 className="mt-3 text-2xl font-semibold tracking-tight md:text-3xl">
              固定<span className="text-white/50">vs</span>変動の「損益分岐点」を、<span className="text-white/90">月次</span>で可視化
            </h1>
            <p className="mt-2 max-w-2xl text-sm text-white/60">
              5年ルール・125%ルール・金利シナリオ・住宅ローン控除（簡易）を反映。
              <span className="text-white/80">YouTubeの解説素材として、そのまま使える</span>画面構成に最適化しています。
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => copyCSV()}
              className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-xs text-white/80 hover:bg-white/10"
            >
              <ClipboardCopy className="h-4 w-4" />
              月次データをCSVでコピー
            </button>
          </div>
        </div>

        <div className="mt-7 grid gap-5 lg:grid-cols-[420px_1fr]">
          {/* LEFT: settings */}
          <div className="space-y-5">
            <Card>
              <CardHeader
                title="機能仕様チェックリスト"
                subtitle="YouTubeで説明しやすいように、主要要件を“実装済み”として整理"
                icon={<Shield className="h-5 w-5" />}
              />
              <CardBody className="space-y-2">
                {[
                  "5年ルール（返済額の見直しは原則5年ごと）",
                  "125%ルール（見直し時、返済額の上昇は最大125%）",
                  "金利上昇シナリオ：複数段（○年後に±○%）",
                  "住宅ローン控除：0.7%×13年（上限・実効率で調整可能）",
                  "損益分岐点：自動検出しグラフで強調",
                  "限界値：変動が“最大何%まで”なら固定と同等かを算出",
                  "Recharts：ホバーで月次詳細（アニメーション）",
                  "返済額推移チャート（変動の段差を可視化）",
                  "残高推移チャート（125%ルールの副作用を可視化）",
                  "表（年次サマリー）＋CSVコピーで素材化",
                ].map((t) => (
                  <div key={t} className="flex items-start gap-2 rounded-xl border border-white/10 bg-black/20 px-3 py-2">
                    <div className="mt-0.5 h-4 w-4 rounded border border-white/20 bg-white/15" />
                    <div className="text-xs leading-relaxed text-white/70">{t}</div>
                  </div>
                ))}
              </CardBody>
            </Card>

            <Card>
              <CardHeader
                title="入力パラメータ"
                subtitle="左側で操作 → 右側の結論とグラフが即更新"
                icon={<SlidersHorizontal className="h-5 w-5" />}
              />
              <CardBody className="space-y-5">
                {/* principal */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label>借入額</Label>
                    <Pill>
                      <BadgeJapaneseYen className="mr-1 h-3.5 w-3.5" />
                      {formatJPY(principal)}
                    </Pill>
                  </div>
                  <Slider value={principal} onChange={setPrincipal} min={10000000} max={150000000} step={500000} />
                  <div className="grid grid-cols-2 gap-2">
                    <NumberInput value={principal / 10000} onChange={(v) => setPrincipal(Math.round(v * 10000))} step={10} min={1000} max={15000} suffix="万円" />
                    <div className="rounded-xl border border-white/10 bg-black/20 px-3 py-2 text-xs text-white/60">
                      目安：<span className="text-white/80">1,000万〜1.5億</span>
                    </div>
                  </div>
                </div>

                {/* term */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label>返済期間</Label>
                    <Pill>{termYears}年</Pill>
                  </div>
                  <Slider value={termYears} onChange={setTermYears} min={10} max={50} step={1} />
                </div>

                <Divider />

                {/* rates */}
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-2">
                    <Label>固定金利（年）</Label>
                    <NumberInput value={fixedRatePct} onChange={setFixedRatePct} step={0.01} min={0} max={10} suffix="%" />
                    <Pill className="border-amber-300/20 bg-amber-300/10 text-amber-200">
                      固定 = ゴールド
                    </Pill>
                  </div>

                  <div className="space-y-2">
                    <Label>変動 初期金利（年）</Label>
                    <NumberInput value={varBaseRatePct} onChange={setVarBaseRatePct} step={0.01} min={-2} max={10} suffix="%" />
                    <Pill className="border-cyan-300/20 bg-cyan-300/10 text-cyan-200">
                      変動 = シアン
                    </Pill>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-2">
                    <Label>5年ルール</Label>
                    <div className="flex items-center justify-between rounded-xl border border-white/10 bg-black/20 px-3 py-2">
                      <div className="text-xs text-white/60">返済額の見直しは原則5年ごと</div>
                      <Toggle checked={fiveYearRule} onChange={setFiveYearRule} />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label>125%ルール</Label>
                    <div className="flex items-center justify-between rounded-xl border border-white/10 bg-black/20 px-3 py-2">
                      <div className="text-xs text-white/60">見直し時の返済額上昇は最大125%</div>
                      <Toggle checked={rule125} onChange={setRule125} />
                    </div>
                  </div>
                </div>

                <div className="space-y-2">
                  <Label>金利レビュー粒度</Label>
                  <div className="grid grid-cols-2 gap-2">
                    <NumberInput value={varRateReviewMonths} onChange={(v) => setVarRateReviewMonths(clamp(Math.round(v), 1, 12))} step={1} min={1} max={12} suffix="ヶ月" />
                    <div className="rounded-xl border border-white/10 bg-black/20 px-3 py-2 text-xs text-white/60">
                      例：<span className="text-white/80">6ヶ月</span>（半年）
                    </div>
                  </div>
                </div>

                <Divider />

                {/* scenario steps */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label>金利上昇（変動）シナリオ</Label>
                    <button
                      onClick={() => setSteps((s) => [...s, { afterYear: 10, deltaPct: 0.5 }])}
                      className="inline-flex items-center gap-1 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-white/80 hover:bg-white/10"
                    >
                      <Plus className="h-4 w-4" />
                      追加
                    </button>
                  </div>

                  <div className="space-y-2">
                    {steps.map((s, idx) => (
                      <div key={idx} className="grid grid-cols-[1fr_1fr_36px] gap-2">
                        <div className="rounded-xl border border-white/10 bg-black/20 px-3 py-2">
                          <div className="text-[11px] text-white/50">○年後</div>
                          <NumberInput
                            value={s.afterYear}
                            onChange={(v) =>
                              setSteps((prev) => prev.map((p, i) => (i === idx ? { ...p, afterYear: clamp(Math.round(v), 0, 50) } : p)))
                            }
                            step={1}
                            min={0}
                            max={50}
                            suffix="年"
                          />
                        </div>
                        <div className="rounded-xl border border-white/10 bg-black/20 px-3 py-2">
                          <div className="text-[11px] text-white/50">金利変化</div>
                          <NumberInput
                            value={s.deltaPct}
                            onChange={(v) => setSteps((prev) => prev.map((p, i) => (i === idx ? { ...p, deltaPct: v } : p)))}
                            step={0.01}
                            min={-10}
                            max={10}
                            suffix="%"
                          />
                        </div>
                        <button
                          onClick={() => setSteps((prev) => prev.filter((_, i) => i !== idx))}
                          className="flex items-center justify-center rounded-xl border border-white/10 bg-white/5 text-white/70 hover:bg-white/10"
                          aria-label="remove"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    ))}
                  </div>

                  <div className="text-xs text-white/55">
                    例：<span className="text-white/80">3年後に+0.5%</span>、<span className="text-white/80">8年後に+1.0%</span> のように複数段で設定可能。
                  </div>
                </div>

                <Divider />

                {/* tax */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label>住宅ローン控除（簡易モデル）</Label>
                    <Toggle checked={taxEnabled} onChange={setTaxEnabled} />
                  </div>

                  <div className={cn("grid grid-cols-2 gap-3", !taxEnabled && "opacity-50")}
                       aria-disabled={!taxEnabled}
                  >
                    <div className="space-y-2">
                      <Label>控除率（年）</Label>
                      <NumberInput value={taxRatePct} onChange={setTaxRatePct} step={0.1} min={0} max={3} suffix="%" />
                    </div>
                    <div className="space-y-2">
                      <Label>控除年数</Label>
                      <NumberInput value={taxYears} onChange={(v) => setTaxYears(clamp(Math.round(v), 0, 35))} step={1} min={0} max={35} suffix="年" />
                    </div>
                    <div className="space-y-2">
                      <Label>年間上限（任意）</Label>
                      <NumberInput value={taxAnnualCapJPY} onChange={setTaxAnnualCapJPY} step={10000} min={0} max={1000000} suffix="円" />
                      <div className="text-[11px] text-white/50">0なら上限なし（簡易）</div>
                    </div>
                    <div className="space-y-2">
                      <Label>実効率（満額取れる度合い）</Label>
                      <div className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-black/20 px-3 py-2">
                        <div className="text-xs text-white/60">{Math.round(taxEffectiveRatio * 100)}%</div>
                        <div className="w-2/3">
                          <Slider value={Math.round(taxEffectiveRatio * 100)} onChange={(v) => setTaxEffectiveRatio(v / 100)} min={0} max={100} step={1} />
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="text-xs text-white/55">
                    ※本来は「年末残高」「住宅区分」「税額上限」などで複雑。ここでは <span className="text-white/80">年末残高×控除率</span> をベースに、上限と実効率で調整します。
                  </div>
                </div>
              </CardBody>
            </Card>

            <Card>
              <CardHeader
                title="見せ方のコツ（動画用）"
                subtitle="“固定が安心” vs “変動が得” を数字で説得するための導線"
                icon={<TrendingUp className="h-5 w-5" />}
              />
              <CardBody className="space-y-2 text-xs text-white/65">
                <div className="rounded-xl border border-white/10 bg-black/20 px-3 py-2">
                  ① まずは <span className="text-white/85">損益分岐点</span> を見せる（逆転するなら「いつ」か）。
                </div>
                <div className="rounded-xl border border-white/10 bg-black/20 px-3 py-2">
                  ② 次に <span className="text-white/85">限界値（変動が最大何%までOK）</span> を提示し、リスク許容を言語化。
                </div>
                <div className="rounded-xl border border-white/10 bg-black/20 px-3 py-2">
                  ③ 最後に <span className="text-white/85">バルーン（残高一括）</span> が出るケースを強調して“怖さ”を可視化。
                </div>
              </CardBody>
            </Card>
          </div>

          {/* RIGHT: chart & conclusion */}
          <div className="space-y-5">
            <Card>
              <CardHeader
                title="結論（この条件）"
                subtitle="控除反映後の“実質負担”で比較。損益分岐点と限界値まで一発で提示。"
                icon={<Calculator className="h-5 w-5" />}
              />
              <CardBody>
                <div className="grid gap-3 md:grid-cols-3">
                  <KeyValue label="ヘッドライン" value={<span className="text-white/95">{conclusion.headline}</span>} />
                  <KeyValue label="差額（控除後）" value={<span className="text-white/95">{conclusion.sub}</span>} />
                  <KeyValue label="損益分岐点" value={<span className="text-white/95">{conclusion.beText}</span>} />
                </div>

                <div className="mt-3 grid gap-3 md:grid-cols-3">
                  <KeyValue label="固定：実質負担（総支払−控除）" value={formatJPY(conclusion.fixedNet)} accent="gold" />
                  <KeyValue label="変動：実質負担（総支払−控除）" value={formatJPY(conclusion.varNet)} accent="cyan" />
                  <KeyValue label="変動の限界値" value={<span className="text-white/90">{conclusion.limitText}</span>} />
                </div>

                <Divider />

                <div className="grid gap-3 md:grid-cols-4">
                  <KeyValue label="固定：総支払" value={formatJPY(conclusion.fixedPaid)} accent="gold" />
                  <KeyValue label="変動：総支払" value={formatJPY(conclusion.varPaid)} accent="cyan" />
                  <KeyValue label="固定：控除累計" value={formatJPY(conclusion.fixedTax)} accent="gold" />
                  <KeyValue label="変動：控除累計" value={formatJPY(conclusion.varTax)} accent="cyan" />
                  <KeyValue label="固定：利息合計" value={formatJPY(conclusion.fixedInterest)} accent="gold" />
                  <KeyValue label="変動：利息合計" value={formatJPY(conclusion.varInterest)} accent="cyan" />
                  <KeyValue
                    label="変動：期限時バルーン（残高一括）"
                    value={conclusion.varBalloon > 0 ? formatJPY(conclusion.varBalloon) : "0"}
                    accent={conclusion.varBalloon > 0 ? "cyan" : "neutral"}
                  />
                  <KeyValue label="データ" value={<span className="text-white/70">月次（ホバー） / 年次表</span>} />
                </div>
              </CardBody>
            </Card>

            <Card>
              <CardHeader
                title="累積“実質負担”グラフ（損益分岐点）"
                subtitle="ゴールド＝固定、シアン＝変動。ホバーで月次詳細。"
                icon={<Sparkles className="h-5 w-5" />}
              />
              <CardBody>
                <div className="h-[520px] w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={computed.merged} margin={{ top: 10, right: 30, left: 10, bottom: 10 }}>
                      <CartesianGrid stroke="rgba(255,255,255,0.08)" strokeDasharray="4 10" />
                      <XAxis
                        dataKey="m"
                        type="number"
                        domain={[1, params.termYears * 12]}
                        tick={{ fill: "rgba(255,255,255,0.55)", fontSize: 11 }}
                        tickFormatter={(m) => {
                          const y = Math.ceil(m / 12);
                          const mo = ((m - 1) % 12) + 1;
                          return mo === 1 ? `Y${y}` : "";
                        }}
                      />
                      <YAxis
                        tick={{ fill: "rgba(255,255,255,0.55)", fontSize: 11 }}
                        tickFormatter={(v) => formatMan(v)}
                        width={52}
                      />
                      <Legend
                        wrapperStyle={{ color: "rgba(255,255,255,0.7)", fontSize: 12 }}
                        formatter={(value) => {
                          if (value === "fixedCum") return "固定（累積 実質負担）";
                          if (value === "varCum") return "変動（累積 実質負担）";
                          return value;
                        }}
                      />
                      <Tooltip
                        content={({ active, payload }) => {
                          if (!active || !payload || payload.length === 0) return null;
                          const r = payload[0].payload as any;
                          const month = r.m as number;
                          const y = Math.ceil(month / 12);
                          const mo = ((month - 1) % 12) + 1;
                          return (
                            <div className="min-w-[280px] rounded-2xl border border-white/10 bg-[#0B1020]/95 p-4 shadow-2xl">
                              <div className="text-sm font-semibold text-white/90">{`Y${y} M${mo}（${month}ヶ月目）`}</div>
                              <div className="mt-2 grid grid-cols-2 gap-2 text-xs">
                                <div className="rounded-xl border border-white/10 bg-black/20 p-3">
                                  <div className="text-white/55">固定：累積</div>
                                  <div className="mt-1 font-semibold" style={{ color: GOLD }}>{formatJPY(r.fixedCum)}</div>
                                  <div className="mt-2 text-white/55">当月返済 / 金利</div>
                                  <div className="mt-1 text-white/80">{formatJPY(r.fixedPay)} / {formatPct(r.fixedRate, 2)}</div>
                                  <div className="mt-2 text-white/55">残高</div>
                                  <div className="mt-1 text-white/80">{formatJPY(r.fixedBal)}</div>
                                </div>
                                <div className="rounded-xl border border-white/10 bg-black/20 p-3">
                                  <div className="text-white/55">変動：累積</div>
                                  <div className="mt-1 font-semibold" style={{ color: CYAN }}>{formatJPY(r.varCum)}</div>
                                  <div className="mt-2 text-white/55">当月返済 / 金利</div>
                                  <div className="mt-1 text-white/80">{formatJPY(r.varPay)} / {formatPct(r.varRate, 2)}</div>
                                  <div className="mt-2 text-white/55">残高</div>
                                  <div className="mt-1 text-white/80">{formatJPY(r.varBal)}</div>
                                </div>
                              </div>
                              <div className="mt-3 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-white/70">
                                差（変動−固定）：<span className={r.diff >= 0 ? "text-red-300" : "text-emerald-300"}>{formatJPY(r.diff)}</span>
                              </div>
                            </div>
                          );
                        }}
                      />

                      {computed.be ? (
                        <ReferenceLine
                          x={computed.be.month}
                          stroke="rgba(255,255,255,0.45)"
                          strokeDasharray="6 6"
                          label={{ value: `BE：${computed.be.approxLabel}`, position: "top", fill: "rgba(255,255,255,0.7)", fontSize: 12 }}
                        />
                      ) : null}

                      <Line
                        type="monotone"
                        dataKey="fixedCum"
                        stroke={GOLD}
                        strokeWidth={2.5}
                        dot={false}
                        isAnimationActive
                      />
                      <Line
                        type="monotone"
                        dataKey="varCum"
                        stroke={CYAN}
                        strokeWidth={2.5}
                        dot={false}
                        isAnimationActive
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>

                <div className="mt-4 grid gap-3 md:grid-cols-3">
                  <div className="rounded-2xl border border-white/10 bg-black/20 p-4">
                    <div className="text-xs text-white/55">読み方</div>
                    <div className="mt-2 text-sm text-white/80">
                      <span className="font-semibold" style={{ color: GOLD }}>固定</span> と <span className="font-semibold" style={{ color: CYAN }}>変動</span> の線が交差する地点が損益分岐点。
                    </div>
                  </div>
                  <div className="rounded-2xl border border-white/10 bg-black/20 p-4">
                    <div className="text-xs text-white/55">注意</div>
                    <div className="mt-2 text-sm text-white/80">
                      125%ルールで返済額が追いつかないと、<span className="text-white/95">期限時に残高一括</span>が発生し得ます。
                    </div>
                  </div>
                  <div className="rounded-2xl border border-white/10 bg-black/20 p-4">
                    <div className="text-xs text-white/55">素材化</div>
                    <div className="mt-2 text-sm text-white/80">
                      下の年次表はスクショで使えます。月次はCSVコピーでグラフ素材に。
                    </div>
                  </div>
                </div>
              </CardBody>
            </Card>

            <Card>
              <CardHeader
                title="返済額推移（段差の見える化）"
                subtitle="固定は基本フラット。変動は（5年ルールONなら）5年ごとに段差。125%ルールONなら上昇に上限がかかる。"
                icon={<TrendingUp className="h-5 w-5" />}
              />
              <CardBody>
                <div className="h-[360px] w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={computed.merged} margin={{ top: 10, right: 30, left: 10, bottom: 10 }}>
                      <CartesianGrid stroke="rgba(255,255,255,0.08)" strokeDasharray="4 10" />
                      <XAxis
                        dataKey="m"
                        type="number"
                        domain={[1, params.termYears * 12]}
                        tick={{ fill: "rgba(255,255,255,0.55)", fontSize: 11 }}
                        tickFormatter={(m) => {
                          const y = Math.ceil(m / 12);
                          const mo = ((m - 1) % 12) + 1;
                          return mo === 1 ? `Y${y}` : "";
                        }}
                      />
                      <YAxis
                        tick={{ fill: "rgba(255,255,255,0.55)", fontSize: 11 }}
                        tickFormatter={(v) => formatMan(v)}
                        width={52}
                      />
                      <Legend
                        wrapperStyle={{ color: "rgba(255,255,255,0.7)", fontSize: 12 }}
                        formatter={(value) => {
                          if (value === "fixedPay") return "固定（当月返済額）";
                          if (value === "varPay") return "変動（当月返済額）";
                          return value;
                        }}
                      />
                      <Tooltip
                        content={({ active, payload }) => {
                          if (!active || !payload || payload.length === 0) return null;
                          const r = payload[0].payload as any;
                          const month = r.m as number;
                          const y = Math.ceil(month / 12);
                          const mo = ((month - 1) % 12) + 1;
                          return (
                            <div className="min-w-[300px] rounded-2xl border border-white/10 bg-[#0B1020]/95 p-4 shadow-2xl">
                              <div className="text-sm font-semibold text-white/90">{`Y${y} M${mo}（${month}ヶ月目）`}</div>
                              <div className="mt-2 grid grid-cols-2 gap-2 text-xs">
                                <div className="rounded-xl border border-white/10 bg-black/20 p-3">
                                  <div className="text-white/55">固定：返済額</div>
                                  <div className="mt-1 font-semibold" style={{ color: GOLD }}>{formatJPY(r.fixedPay)}</div>
                                  <div className="mt-2 text-white/55">内訳（利息 / 元金）</div>
                                  <div className="mt-1 text-white/80">{formatJPY(r.fixedInt)} / {formatJPY(r.fixedPrin)}</div>
                                  <div className="mt-2 text-white/55">金利</div>
                                  <div className="mt-1 text-white/80">{formatPct(r.fixedRate, 2)}</div>
                                </div>
                                <div className="rounded-xl border border-white/10 bg-black/20 p-3">
                                  <div className="text-white/55">変動：返済額</div>
                                  <div className="mt-1 font-semibold" style={{ color: CYAN }}>{formatJPY(r.varPay)}</div>
                                  <div className="mt-2 text-white/55">内訳（利息 / 元金）</div>
                                  <div className="mt-1 text-white/80">{formatJPY(r.varInt)} / {formatJPY(r.varPrin)}</div>
                                  <div className="mt-2 text-white/55">金利</div>
                                  <div className="mt-1 text-white/80">{formatPct(r.varRate, 2)}</div>
                                </div>
                              </div>
                              {r.varNeg ? (
                                <div className="mt-3 rounded-xl border border-red-400/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                                  ⚠️ この月は <span className="text-red-100">利息が返済額を上回り</span>、元本が増える（ネガティブ償却）可能性があります。
                                </div>
                              ) : null}
                            </div>
                          );
                        }}
                      />

                      {fiveYearRule
                        ? fiveYearMarks.map((x) => (
                            <ReferenceLine
                              key={`pay-${x}`}
                              x={x}
                              stroke="rgba(255,255,255,0.18)"
                              strokeDasharray="6 10"
                            />
                          ))
                        : null}

                      <Line type="monotone" dataKey="fixedPay" stroke={GOLD} strokeWidth={2.5} dot={false} isAnimationActive />
                      <Line type="monotone" dataKey="varPay" stroke={CYAN} strokeWidth={2.5} dot={false} isAnimationActive />
                    </LineChart>
                  </ResponsiveContainer>
                </div>

                <div className="mt-4 grid gap-3 md:grid-cols-3">
                  <div className="rounded-2xl border border-white/10 bg-black/20 p-4">
                    <div className="text-xs text-white/55">見どころ</div>
                    <div className="mt-2 text-sm text-white/80">変動は“返済額が急に上がらない”代わりに、残高が減りにくくなることがあります。</div>
                  </div>
                  <div className="rounded-2xl border border-white/10 bg-black/20 p-4">
                    <div className="text-xs text-white/55">5年ルール</div>
                    <div className="mt-2 text-sm text-white/80">縦の点線が5年ごとの境目。段差が出るのが“説明しやすい絵”になります。</div>
                  </div>
                  <div className="rounded-2xl border border-white/10 bg-black/20 p-4">
                    <div className="text-xs text-white/55">125%ルール</div>
                    <div className="mt-2 text-sm text-white/80">上がり幅に上限があるため、金利が上がる局面では“追いつかない月”が出ます。</div>
                  </div>
                </div>
              </CardBody>
            </Card>

            <Card>
              <CardHeader
                title="残高推移（125%ルールの副作用）"
                subtitle="返済額が抑えられる分、利息が勝つと残高が減らない／増えることがある。"
                icon={<Shield className="h-5 w-5" />}
              />
              <CardBody>
                <div className="h-[360px] w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={computed.merged} margin={{ top: 10, right: 30, left: 10, bottom: 10 }}>
                      <CartesianGrid stroke="rgba(255,255,255,0.08)" strokeDasharray="4 10" />
                      <XAxis
                        dataKey="m"
                        type="number"
                        domain={[1, params.termYears * 12]}
                        tick={{ fill: "rgba(255,255,255,0.55)", fontSize: 11 }}
                        tickFormatter={(m) => {
                          const y = Math.ceil(m / 12);
                          const mo = ((m - 1) % 12) + 1;
                          return mo === 1 ? `Y${y}` : "";
                        }}
                      />
                      <YAxis
                        tick={{ fill: "rgba(255,255,255,0.55)", fontSize: 11 }}
                        tickFormatter={(v) => formatMan(v)}
                        width={52}
                      />
                      <Legend
                        wrapperStyle={{ color: "rgba(255,255,255,0.7)", fontSize: 12 }}
                        formatter={(value) => {
                          if (value === "fixedBal") return "固定（残高）";
                          if (value === "varBal") return "変動（残高）";
                          return value;
                        }}
                      />
                      <Tooltip
                        content={({ active, payload }) => {
                          if (!active || !payload || payload.length === 0) return null;
                          const r = payload[0].payload as any;
                          const month = r.m as number;
                          const y = Math.ceil(month / 12);
                          const mo = ((month - 1) % 12) + 1;
                          return (
                            <div className="min-w-[300px] rounded-2xl border border-white/10 bg-[#0B1020]/95 p-4 shadow-2xl">
                              <div className="text-sm font-semibold text-white/90">{`Y${y} M${mo}（${month}ヶ月目）`}</div>
                              <div className="mt-2 grid grid-cols-2 gap-2 text-xs">
                                <div className="rounded-xl border border-white/10 bg-black/20 p-3">
                                  <div className="text-white/55">固定：残高</div>
                                  <div className="mt-1 font-semibold" style={{ color: GOLD }}>{formatJPY(r.fixedBal)}</div>
                                  <div className="mt-2 text-white/55">当月（利息 / 元金）</div>
                                  <div className="mt-1 text-white/80">{formatJPY(r.fixedInt)} / {formatJPY(r.fixedPrin)}</div>
                                </div>
                                <div className="rounded-xl border border-white/10 bg-black/20 p-3">
                                  <div className="text-white/55">変動：残高</div>
                                  <div className="mt-1 font-semibold" style={{ color: CYAN }}>{formatJPY(r.varBal)}</div>
                                  <div className="mt-2 text-white/55">当月（利息 / 元金）</div>
                                  <div className="mt-1 text-white/80">{formatJPY(r.varInt)} / {formatJPY(r.varPrin)}</div>
                                </div>
                              </div>
                              {r.varNeg ? (
                                <div className="mt-3 rounded-xl border border-red-400/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                                  ⚠️ ネガティブ償却：<span className="text-red-100">残高が増える方向</span>に振れています（返済額＜利息）。
                                </div>
                              ) : null}
                            </div>
                          );
                        }}
                      />

                      {fiveYearRule
                        ? fiveYearMarks.map((x) => (
                            <ReferenceLine
                              key={`bal-${x}`}
                              x={x}
                              stroke="rgba(255,255,255,0.18)"
                              strokeDasharray="6 10"
                            />
                          ))
                        : null}

                      <Line type="monotone" dataKey="fixedBal" stroke={GOLD} strokeWidth={2.5} dot={false} isAnimationActive />
                      <Line type="monotone" dataKey="varBal" stroke={CYAN} strokeWidth={2.5} dot={false} isAnimationActive />
                    </LineChart>
                  </ResponsiveContainer>
                </div>

                <div className="mt-4 grid gap-3 md:grid-cols-3">
                  <div className="rounded-2xl border border-white/10 bg-black/20 p-4">
                    <div className="text-xs text-white/55">ここが怖い</div>
                    <div className="mt-2 text-sm text-white/80">“返済額が上がらない”ことが安全とは限りません。残高が残れば最後に一括が来ます。</div>
                  </div>
                  <div className="rounded-2xl border border-white/10 bg-black/20 p-4">
                    <div className="text-xs text-white/55">動画の一言</div>
                    <div className="mt-2 text-sm text-white/80">「返済額が抑えられる＝得」ではなく、「残高が減っているか」を必ず確認。</div>
                  </div>
                  <div className="rounded-2xl border border-white/10 bg-black/20 p-4">
                    <div className="text-xs text-white/55">改善策の示唆</div>
                    <div className="mt-2 text-sm text-white/80">繰上返済・頭金・借入額調整・固定比率の見直し…など対策をセットで語ると説得力が出ます。</div>
                  </div>
                </div>
              </CardBody>
            </Card>

            <Card>
              <CardHeader
                title="年次サマリー（スクショ用の表）"
                subtitle="各年末の累積負担・残高・控除累計。差（変動−固定）で逆転を確認。"
                icon={<BadgeJapaneseYen className="h-5 w-5" />}
              />
              <CardBody>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[820px] border-separate border-spacing-0">
                    <thead>
                      <tr className="text-left text-xs text-white/60">
                        <th className="sticky left-0 z-10 bg-[#070B14] py-2 pr-3">年</th>
                        <th className="py-2 pr-3">固定：累積（実質）</th>
                        <th className="py-2 pr-3">変動：累積（実質）</th>
                        <th className="py-2 pr-3">差（変動−固定）</th>
                        <th className="py-2 pr-3">固定：残高</th>
                        <th className="py-2 pr-3">変動：残高</th>
                        <th className="py-2 pr-3">固定：控除累計</th>
                        <th className="py-2 pr-3">変動：控除累計</th>
                      </tr>
                    </thead>
                    <tbody>
                      {computed.annual.map((r) => (
                        <tr key={r.y} className="text-xs text-white/75">
                          <td className="sticky left-0 z-10 bg-[#070B14] py-2 pr-3">
                            <div className="inline-flex items-center gap-2">
                              <span className="rounded-lg border border-white/10 bg-white/5 px-2 py-1">{r.y}年</span>
                            </div>
                          </td>
                          <td className="py-2 pr-3" style={{ color: "rgba(212,175,55,0.95)" }}>{formatJPY(r.fixedCum)}</td>
                          <td className="py-2 pr-3" style={{ color: "rgba(34,211,238,0.95)" }}>{formatJPY(r.varCum)}</td>
                          <td className={cn("py-2 pr-3", r.diff >= 0 ? "text-red-300" : "text-emerald-300")}>
                            {formatJPY(r.diff)}
                          </td>
                          <td className="py-2 pr-3">{formatJPY(r.fixedBal)}</td>
                          <td className="py-2 pr-3">{formatJPY(r.varBal)}</td>
                          <td className="py-2 pr-3">{formatJPY(r.fixedTaxCum)}</td>
                          <td className="py-2 pr-3">{formatJPY(r.varTaxCum)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <Divider />

                <div className="rounded-2xl border border-white/10 bg-black/20 p-4 text-xs text-white/65">
                  <div className="flex items-start gap-2">
                    <div className="mt-0.5 rounded-lg border border-white/10 bg-white/5 p-2 text-white/70">
                      <Sparkles className="h-4 w-4" />
                    </div>
                    <div className="leading-relaxed">
                      <div className="text-white/85">この表はそのままYouTube素材に。</div>
                      <div className="mt-1">
                        追加で「返済額推移（変動は5年ごとに段差）」「残高推移（125%で増えるケース）」のグラフも欲しければ、
                        同じロジックで2本目のチャートを追加できます。
                      </div>
                    </div>
                  </div>
                </div>
              </CardBody>
            </Card>
          </div>
        </div>

        <div className="mt-8 text-center text-xs text-white/35">
          © Mortgage Break-even Simulator — Mizuchi Edition / educational simulation (not financial advice)
        </div>
      </div>
    </div>
  );
}
