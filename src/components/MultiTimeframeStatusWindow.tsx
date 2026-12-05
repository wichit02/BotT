import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  Bell,
  BellOff,
  ChevronRight,
  Minus,
  Radio,
  RefreshCw,
} from 'lucide-react';
import { SYMBOL_SPECS, type TradingSymbol } from '../lib/aoSimulator';
import { type CisdTimeframe, type LastCisdSignalInfo } from '../lib/cisdDetector';
import { generateInitialCisdSeries } from '../lib/m15CisdSimulator';
import t305LogoImg from '../assets/images/t305_brand_logo_1796206197205.jpg';

export type StatusChartTimeframe = 'H4' | 'M30' | 'M15' | 'M5' | 'M1';

export interface TimeframeStatusItem {
  timeframe: StatusChartTimeframe;
  strategy: 'CISD';
  ok: boolean;
  status: 'UP' | 'DOWN' | 'NEUTRAL';
  cisdSignal?: 'BUY' | 'SELL' | null;
  lastSignalInfo?: LastCisdSignalInfo | null;
  currentPrice: number;
  latestBearCisdLevel?: number | null;
  latestBullCisdLevel?: number | null;
  marketState: string;
  fetchedAt: string;
  error?: string;
}

interface MultiTimeframeStatusWindowProps {
  symbol?: TradingSymbol;
  selectedTimeframe: StatusChartTimeframe;
  onSelectTimeframeForChart: (tf: StatusChartTimeframe) => void;
  isWebMode?: boolean;
}

const STATUS_TIMEFRAMES: StatusChartTimeframe[] = ['H4', 'M30', 'M15', 'M5', 'M1'];

export const MultiTimeframeStatusWindow: React.FC<
  MultiTimeframeStatusWindowProps
> = ({ symbol = 'US100', selectedTimeframe, onSelectTimeframeForChart, isWebMode = false }) => {
  const spec = SYMBOL_SPECS[symbol];

  const [mode, setMode] = useState<'live' | 'sim'>('live');
  const [items, setItems] = useState<TimeframeStatusItem[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);

  const buildSimStatuses = useCallback((): TimeframeStatusItem[] => {
    const nowIso = new Date().toISOString();

    return STATUS_TIMEFRAMES.map((tf: CisdTimeframe) => {
      const series = generateInitialCisdSeries(symbol, tf, 96);
      const latest = series.bars[series.bars.length - 1];
      const closed = series.bars[series.bars.length - 2];
      const trend =
        series.currentTrend ??
        (latest && latest.close > latest.open
          ? 'BUY'
          : latest && latest.close < latest.open
          ? 'SELL'
          : null);

      return {
        timeframe: tf,
        strategy: 'CISD',
        ok: true,
        status: trend === 'BUY' ? 'UP' : trend === 'SELL' ? 'DOWN' : 'NEUTRAL',
        cisdSignal: series.currentTrend,
        lastSignalInfo: series.lastSignalInfo,
        currentPrice: latest?.close ?? closed?.close ?? spec.basePrice,
        latestBearCisdLevel: series.latestBearCisdLevel,
        latestBullCisdLevel: series.latestBullCisdLevel,
        marketState: 'SIM',
        fetchedAt: nowIso,
      };
    });
  }, [spec.basePrice, symbol]);

  const fetchLiveStatuses = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const cisdRes = await fetch(
        `/api/market/cisd-status?symbol=${encodeURIComponent(symbol)}`
      );

      if (!cisdRes.ok) {
        throw new Error('ดึงสถานะ H4 / M30 / M15 / M5 / M1 ไม่สำเร็จ');
      }

      const cisdData = (await cisdRes.json()) as {
        timeframes: Array<{
          timeframe: string;
          ok: boolean;
          status: 'UP' | 'DOWN' | 'NEUTRAL';
          cisdSignal: 'BUY' | 'SELL' | null;
          lastSignalInfo: LastCisdSignalInfo | null;
          currentPrice: number;
          latestBearCisdLevel: number | null;
          latestBullCisdLevel: number | null;
          marketState: string;
          fetchedAt: string;
          error?: string;
        }>;
        fetchedAt: string;
      };

      const nextItems: TimeframeStatusItem[] = [];
      for (const tf of STATUS_TIMEFRAMES) {
        const raw = cisdData.timeframes.find((t) => t.timeframe === tf);
        if (raw) {
          nextItems.push({
            timeframe: tf,
            strategy: 'CISD',
            ok: raw.ok,
            status: raw.status,
            cisdSignal: raw.cisdSignal,
            lastSignalInfo: raw.lastSignalInfo,
            currentPrice: raw.currentPrice,
            latestBearCisdLevel: raw.latestBearCisdLevel,
            latestBullCisdLevel: raw.latestBullCisdLevel,
            marketState: raw.marketState,
            fetchedAt: raw.fetchedAt,
            error: raw.error,
          });
        }
      }

      if (nextItems.length === 0) {
        throw new Error('ดึงสถานะ H4 / M30 / M15 / M5 / M1 ไม่สำเร็จ');
      }

      setItems(nextItems);
      setLastUpdated(
        new Date().toLocaleTimeString('th-TH', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        })
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'ไม่สามารถเชื่อมต่อข้อมูลตลาดจริงได้');
    } finally {
      setIsLoading(false);
    }
  }, [symbol]);

  useEffect(() => {
    if (mode === 'sim') {
      setItems(buildSimStatuses());
      setIsLoading(false);
      setErrorMsg(null);
      setLastUpdated(
        new Date().toLocaleTimeString('th-TH', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        })
      );
      return;
    }

    void fetchLiveStatuses();
    const timer = window.setInterval(() => {
      void fetchLiveStatuses();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [mode, fetchLiveStatuses, buildSimStatuses]);

  const summary = useMemo(() => {
    let upCount = 0;
    let downCount = 0;
    for (const item of items) {
      if (item.status === 'UP') upCount += 1;
      else if (item.status === 'DOWN') downCount += 1;
    }

    let overallLabel = 'กำลังโหลดข้อมูล';
    let overallTone: 'up' | 'down' | 'mixed' = 'mixed';
    if (items.length > 0) {
      if (upCount === items.length) {
        overallLabel = 'ทุก Timeframe CISD ขาขึ้นสอดคล้องกัน';
        overallTone = 'up';
      } else if (downCount === items.length) {
        overallLabel = 'ทุก Timeframe CISD ขาลงสอดคล้องกัน';
        overallTone = 'down';
      } else if (upCount > 0 && downCount > 0) {
        overallLabel = 'ทิศทางแต่ละ Timeframe ต่างกัน';
        overallTone = 'mixed';
      } else if (upCount > 0) {
        overallLabel = 'มีสัญญาณฝั่งขึ้น';
        overallTone = 'up';
      } else if (downCount > 0) {
        overallLabel = 'มีสัญญาณฝั่งลง';
        overallTone = 'down';
      } else {
        overallLabel = 'รอสัญญาณ CISD ปิดแท่งใหม่';
        overallTone = 'mixed';
      }
    }

    return { upCount, downCount, overallLabel, overallTone };
  }, [items]);

  const handleRefresh = () => {
    if (mode === 'live') {
      void fetchLiveStatuses();
    } else {
      setItems(buildSimStatuses());
      setLastUpdated(
        new Date().toLocaleTimeString('th-TH', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        })
      );
    }
  };

  return (
    <section className="space-y-5">
      {errorMsg && mode === 'live' && (
        <div className="rounded-xl border border-rose-200/70 dark:border-rose-500/30 bg-rose-50/60 dark:bg-rose-950/45 px-4 py-3.5 text-sm text-rose-800 dark:text-rose-200">
          {errorMsg}
        </div>
      )}

      {!isWebMode && (
        <div className="rounded-2xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] px-5 py-4 text-slate-900 dark:text-slate-100 shadow-xs sm:px-6 sm:py-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3.5">
              <img
                src={t305LogoImg}
                alt="โลโก้ T305"
                referrerPolicy="no-referrer"
                className="h-11 w-11 shrink-0 rounded-xl bg-white object-cover ring-1 ring-slate-200/90 dark:ring-slate-700/80"
              />
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold tracking-tight text-slate-900 dark:text-slate-100 sm:text-lg">
                    T305 · สรุปสถานะ CISD (H4, M30, M15, M5 &amp; M1) · {symbol}
                  </h2>
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-0.5 text-xs font-medium text-slate-700 dark:text-slate-300">
                    {spec.brokerLabel}
                  </span>
                </div>
                <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
                  เปรียบเทียบโครงสร้าง CISD Timeframe H4 (ดูแนวโน้มหลัก ไม่แจ้งเตือน) กับ M30, M15, M5 และ M1
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-400 sm:text-sm">
              {lastUpdated && (
                <span className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-1.5 font-mono tabular-nums">
                  อัปเดต {lastUpdated}
                </span>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="overflow-hidden rounded-2xl border border-slate-200/80 dark:border-slate-800/90 bg-[#f9fafc] dark:bg-[#0b1120]">
        {/* Top Controls Row (Studio/sim mode only; hidden on live web) */}
        {!isWebMode && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/70 dark:border-slate-800 bg-slate-100/60 dark:bg-slate-900/70 px-5 py-4 sm:px-6">
            <div className="flex items-center gap-1.5 rounded-xl bg-slate-200/65 dark:bg-slate-950/80 p-1">
              <button
                type="button"
                onClick={() => setMode('live')}
                className={`inline-flex h-10 items-center gap-2 rounded-lg px-4 text-sm font-medium whitespace-nowrap shrink-0 transition-colors ${
                  mode === 'live'
                    ? 'bg-[#fcfdfe] dark:bg-slate-800 text-slate-800 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-100'
                }`}
              >
                <Radio className="h-4 w-4 text-emerald-600/90 dark:text-emerald-400" />
                กราฟจริง
              </button>
              <button
                type="button"
                onClick={() => setMode('sim')}
                className={`h-10 rounded-lg px-4 text-sm font-medium whitespace-nowrap shrink-0 transition-colors ${
                  mode === 'sim'
                    ? 'bg-[#fcfdfe] dark:bg-slate-800 text-slate-800 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-100'
                }`}
              >
                จำลอง
              </button>
            </div>

            <button
              type="button"
              onClick={handleRefresh}
              disabled={isLoading}
              className="inline-flex h-10 items-center gap-2 rounded-xl border border-slate-200/80 dark:border-slate-700 bg-[#fcfdfe] dark:bg-slate-900 px-4 text-sm font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0 transition-colors hover:bg-slate-100/80 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={`h-4 w-4 text-slate-500 dark:text-slate-400 ${isLoading ? 'animate-spin' : ''}`} />
              รีเฟรชข้อมูล
            </button>
          </div>
        )}

        {/* Overall Summary Strip */}
        <div className="flex flex-col gap-3 border-b border-slate-200/70 dark:border-slate-800 bg-[#fcfdfe] dark:bg-[#0e1525] px-5 py-5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div className="flex items-center gap-3.5">
            <span
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${
                summary.overallTone === 'up'
                  ? 'bg-emerald-100/65 dark:bg-emerald-950/60 text-emerald-700/90 dark:text-emerald-400'
                  : summary.overallTone === 'down'
                  ? 'bg-rose-100/65 dark:bg-rose-950/60 text-rose-700/90 dark:text-rose-400'
                  : 'bg-slate-200/65 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
              }`}
            >
              {summary.overallTone === 'up' ? (
                <ArrowUpRight className="h-5 w-5" />
              ) : summary.overallTone === 'down' ? (
                <ArrowDownRight className="h-5 w-5" />
              ) : (
                <Minus className="h-5 w-5" />
              )}
            </span>
            <div>
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400 sm:text-sm">
                ภาพรวมระบบ (H4 · M30 · M15 · M5 · M1 CISD)
              </p>
              <p
                className={`mt-0.5 text-base font-semibold sm:text-lg ${
                  summary.overallTone === 'up'
                    ? 'text-emerald-800/90 dark:text-emerald-300'
                    : summary.overallTone === 'down'
                    ? 'text-rose-800/90 dark:text-rose-300'
                    : 'text-slate-700 dark:text-slate-200'
                }`}
              >
                {summary.overallLabel}
              </p>
            </div>
          </div>

          <div className="inline-flex items-center gap-3.5 self-start rounded-xl border border-slate-200/70 dark:border-slate-800 bg-slate-100/60 dark:bg-slate-900/80 px-4 py-2 text-sm font-semibold tabular-nums whitespace-nowrap sm:self-auto">
            <span className="text-emerald-700/90 dark:text-emerald-400">ฝั่งขึ้น {summary.upCount}</span>
            <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">
              |
            </span>
            <span className="text-rose-700/90 dark:text-rose-400">ฝั่งลง {summary.downCount}</span>
          </div>
        </div>

        {/* 5 Cards: H4 CISD (No Alert), M30, M15, M5 & M1 CISD */}
        <div className="grid grid-cols-1 gap-4 p-4 sm:p-6 md:grid-cols-2 lg:grid-cols-3">
          {STATUS_TIMEFRAMES.map((tf) => {
            const item = items.find((i) => i.timeframe === tf);
            const isH4 = tf === 'H4';
            const isUp = item?.status === 'UP';
            const isDown = item?.status === 'DOWN';
            const isSelected = selectedTimeframe === tf;

            const activeCisdWatch = isUp
              ? item?.latestBearCisdLevel
              : isDown
              ? item?.latestBullCisdLevel
              : item?.latestBullCisdLevel ?? item?.latestBearCisdLevel;

            const activeWatchLabel = isUp
              ? 'แนว CISD กลับตัวลง'
              : isDown
              ? 'แนว CISD กลับตัวขึ้น'
              : 'ระดับ CISD เฝ้าดู';

            return (
              <button
                key={`status-card-${tf}`}
                type="button"
                onClick={() => onSelectTimeframeForChart(tf)}
                className={`group flex flex-col justify-between rounded-2xl border p-5 sm:p-6 text-left transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 ${
                  isUp
                    ? 'border-emerald-200/75 dark:border-emerald-500/30 bg-emerald-50/45 dark:bg-emerald-950/25 hover:bg-emerald-50/75 dark:hover:bg-emerald-950/40'
                    : isDown
                    ? 'border-rose-200/75 dark:border-rose-500/30 bg-rose-50/45 dark:bg-rose-950/25 hover:bg-rose-50/75 dark:hover:bg-rose-950/40'
                    : 'border-slate-200/80 dark:border-slate-800 bg-[#fcfdfe] dark:bg-[#0e1525] hover:bg-slate-100/70 dark:hover:bg-slate-800/60'
                } ${isSelected ? 'ring-1 ring-slate-300/80 dark:ring-slate-700/80' : ''}`}
              >
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2.5">
                      <span className="font-mono text-xl font-bold tracking-tight text-slate-800 dark:text-slate-100 sm:text-2xl">
                        {tf}
                      </span>
                      <span className="rounded-lg bg-slate-200/60 dark:bg-slate-800 px-2.5 py-0.5 text-xs font-medium text-slate-600 dark:text-slate-300 sm:text-sm">
                        {isH4
                          ? 'CISD (4 ชั่วโมง)'
                          : tf === 'M30'
                          ? 'CISD (30 นาที)'
                          : tf === 'M15'
                          ? 'CISD (15 นาที)'
                          : tf === 'M5'
                          ? 'CISD (5 นาที)'
                          : 'CISD (1 นาที)'}
                      </span>
                    </div>

                    {!isWebMode && (
                      <div className="mt-2 inline-flex items-center gap-1.5 text-sm text-slate-600 dark:text-slate-400">
                        {isH4 ? (
                          <>
                            <BellOff className="h-4 w-4 text-sky-600/90 dark:text-sky-400" />
                            <span>ดูแนวโน้มหลักอย่างเดียว (ไม่แจ้งเตือน)</span>
                          </>
                        ) : (
                          <>
                            <Bell className="h-4 w-4 text-amber-600/90 dark:text-amber-400" />
                            <span>แจ้งเตือน {tf} CISD เมื่อจบแท่ง</span>
                          </>
                        )}
                      </div>
                    )}
                  </div>

                  {isLoading && !item ? (
                    <span className="h-12 w-12 shrink-0 animate-pulse rounded-2xl bg-slate-200/70 dark:bg-slate-800" />
                  ) : isUp ? (
                    <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-emerald-100/75 dark:bg-emerald-950/70 text-emerald-700/90 dark:text-emerald-400 transition-transform group-hover:scale-105">
                      <ArrowUpRight className="h-6 w-6" />
                    </span>
                  ) : isDown ? (
                    <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-rose-100/75 dark:bg-rose-950/70 text-rose-700/90 dark:text-rose-400 transition-transform group-hover:scale-105">
                      <ArrowDownRight className="h-6 w-6" />
                    </span>
                  ) : (
                    <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-slate-200/70 dark:bg-slate-800 text-slate-500 dark:text-slate-400">
                      <Minus className="h-6 w-6" />
                    </span>
                  )}
                </div>

                <div
                  className={`${
                    isWebMode ? 'mt-3.5 px-4 py-3' : 'my-5 px-4 py-3.5'
                  } flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200/60 dark:border-slate-800 bg-white/85 dark:bg-[#080d1a]/90`}
                >
                  <div>
                    <p className="text-xs font-medium text-slate-500 dark:text-slate-400 sm:text-sm">
                      ทิศทาง CISD ล่าสุด
                    </p>
                    <p
                      className={`mt-0.5 font-bold tracking-tight ${
                        isWebMode ? 'text-xl sm:text-2xl' : 'text-lg sm:text-xl'
                      } ${
                        isLoading && !item
                          ? 'text-slate-400 dark:text-slate-500'
                          : isUp
                          ? 'text-emerald-700/95 dark:text-emerald-400'
                          : isDown
                          ? 'text-rose-700/95 dark:text-rose-400'
                          : 'text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      {isLoading && !item
                        ? 'กำลังโหลด...'
                        : item?.ok === false
                        ? 'โหลดข้อมูลไม่สำเร็จ'
                        : isUp
                        ? isWebMode
                          ? 'ขาขึ้น'
                          : 'ขาขึ้น (BUY)'
                        : isDown
                        ? isWebMode
                          ? 'ขาลง'
                          : 'ขาลง (SELL)'
                        : 'รอสัญญาณ'}
                    </p>
                  </div>

                  {isWebMode ? (
                    <span className="inline-flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800/80 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 group-hover:bg-slate-200/80 dark:group-hover:bg-slate-700/80 sm:text-sm">
                      เปิดกราฟ {tf}
                      <ChevronRight className="h-4 w-4 text-slate-400 transition-transform group-hover:translate-x-0.5" />
                    </span>
                  ) : (
                    <div className="text-right">
                      <p className="text-xs font-medium text-slate-500 dark:text-slate-400 sm:text-sm">
                        ราคาปัจจุบัน
                      </p>
                      <p className="mt-0.5 font-mono text-base font-semibold text-slate-800 dark:text-slate-100 tabular-nums sm:text-lg">
                        {item && item.currentPrice > 0
                          ? item.currentPrice.toFixed(spec.digits)
                          : '—'}
                      </p>
                    </div>
                  )}
                </div>

                {!isWebMode && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-sm text-slate-600 dark:text-slate-400">
                    <span className="font-medium">
                      {activeCisdWatch !== null && activeCisdWatch !== undefined ? (
                        <>
                          {activeWatchLabel}:{' '}
                          <span className="font-mono font-semibold text-slate-700 dark:text-slate-200 tabular-nums">
                            {activeCisdWatch.toFixed(spec.digits)}
                          </span>
                        </>
                      ) : (
                        'รอสร้างแนวโครงสร้าง CISD ใหม่'
                      )}
                    </span>

                    <span className="inline-flex items-center gap-1 font-medium text-slate-700 dark:text-slate-300 group-hover:text-slate-900 dark:group-hover:text-white">
                      เปิดกราฟ {tf}
                      <ChevronRight className="h-4 w-4 text-slate-400 transition-transform group-hover:translate-x-0.5" />
                    </span>
                  </div>
                )}
              </button>
            );
          })}
        </div>

        {!isWebMode && (
          <div className="border-t border-slate-200/70 dark:border-slate-800 bg-slate-100/50 dark:bg-slate-900/60 px-5 py-3.5 text-center text-sm text-slate-600 dark:text-slate-400 sm:px-6 sm:text-left">
            แตะที่การ์ด <span className="font-semibold text-slate-700 dark:text-slate-200">H4</span>,{' '}
            <span className="font-semibold text-slate-700 dark:text-slate-200">M30</span>,{' '}
            <span className="font-semibold text-slate-700 dark:text-slate-200">M15</span>,{' '}
            <span className="font-semibold text-slate-700 dark:text-slate-200">M5</span> หรือ{' '}
            <span className="font-semibold text-slate-700 dark:text-slate-200">M1</span> เพื่อเปิดดูกราฟแบบละเอียดได้ทันที
          </div>
        )}
      </div>
    </section>
  );
};
