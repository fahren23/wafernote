#!/usr/bin/env node
// 삼성전자(005930) 주가를 받아 주가 파일(price.json)에 적습니다.
//
// 쓰는 법: node scripts/update-price.mjs [주가 파일 경로] [--fallback 다른 주가 파일]
//  - 경로를 비우면 public/price.json 에 씁니다.
//  - 주가나 날짜가 바뀌었을 때만 파일을 고칩니다.
//  - 받아오지 못하면 종료 코드 1로 끝납니다. 이때 --fallback 파일의 날짜가 더 최근이면 그 내용을 대신 씁니다
//    (배포할 때, 사이트 저장소에 이미 올라가 있는 더 새로운 값을 지우지 않으려는 용도).
//
// 사이트 저장소의 자동 갱신 작업(.github/workflows/update-price.yml)도 이 파일을 그대로 복사해 씁니다.
// 그래서 프로젝트의 다른 파일을 불러오지 않고 Node 내장 기능만 씁니다.

import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const CODE = '005930';
const NAME = '삼성전자';
const USER_AGENT = 'Mozilla/5.0 (compatible; price-updater)';
const MIN_PRICE = 1_000;
const MAX_PRICE = 10_000_000;

/** 한국 시간 기준 날짜를 'YYYYMMDD'로 돌려줍니다. offsetDays 만큼 앞뒤로 옮길 수 있습니다. */
export function seoulDate(now = Date.now(), offsetDays = 0) {
  const shifted = new Date(now + 9 * 3_600_000 + offsetDays * 86_400_000);
  return shifted.toISOString().slice(0, 10).replaceAll('-', '');
}

/** 주가와 날짜가 쓸 수 있는 값인지 확인합니다. 아니면 null. */
export function checkPrice(priceWon, date) {
  const price = Number(priceWon);
  if (!Number.isInteger(price) || price < MIN_PRICE || price > MAX_PRICE) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || Number.isNaN(Date.parse(date))) return null;
  return { priceWon: price, date: String(date) };
}

/**
 * 네이버 금융 일별 시세 응답에서 가장 최근 거래일의 종가를 꺼냅니다.
 * 응답은 ["20261222", 시가, 고가, 저가, 종가, 거래량, ...] 줄이 이어진 글자입니다. 장중에는 마지막 줄의 종가 자리에 현재가가 들어 있습니다.
 */
export function parseDailyRows(text) {
  const rows = [...String(text).matchAll(/\[\s*"(\d{8})"\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*,/g)];
  if (!rows.length) return null;
  const [, day, close] = rows.reduce((a, b) => (b[1] > a[1] ? b : a));
  return checkPrice(Number(close), `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`);
}

/** 네이버 금융 종목 기본 정보 응답({ closePrice: "177,600", localTradedAt: "2026-12-22T20:20:23+09:00" })에서 주가를 꺼냅니다. */
export function parseBasic(data) {
  const price = Number(String(data?.closePrice ?? '').replaceAll(',', ''));
  const date = String(data?.localTradedAt ?? '').slice(0, 10);
  return checkPrice(price, date);
}

/** 주가 파일 내용(글자)을 읽어 { priceWon, date }로 돌려줍니다. 읽을 수 없으면 null. */
export function parsePriceFile(text) {
  try {
    const data = JSON.parse(text);
    return checkPrice(data.priceWon, data.date);
  } catch {
    return null;
  }
}

async function get(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

const SOURCES = [
  {
    name: '네이버 금융 일별 시세',
    async load() {
      const url = `https://api.finance.naver.com/siseJson.naver?symbol=${CODE}&requestType=1&startTime=${seoulDate(Date.now(), -14)}&endTime=${seoulDate()}&timeframe=day`;
      return parseDailyRows(await (await get(url)).text());
    },
  },
  {
    name: '네이버 금융 종목 정보',
    async load() {
      return parseBasic(await (await get(`https://m.stock.naver.com/api/stock/${CODE}/basic`)).json());
    },
  },
];

/** 출처를 차례로 시도해 처음 성공한 주가를 돌려줍니다. 모두 실패하면 null. */
async function fetchPrice() {
  for (const source of SOURCES) {
    try {
      const price = await source.load();
      if (price) return { ...price, source: source.name };
      console.error(`${source.name}: 주가를 읽지 못했습니다.`);
    } catch (error) {
      console.error(`${source.name}: ${error.message}`);
    }
  }
  return null;
}

async function readText(path) {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

const won = (n) => `${n.toLocaleString('ko-KR')}원`;

async function main() {
  const args = process.argv.slice(2);
  const fallbackAt = args.indexOf('--fallback');
  const fallbackPath = fallbackAt >= 0 ? args[fallbackAt + 1] : null;
  if (fallbackAt >= 0) args.splice(fallbackAt, 2);
  const target = args[0] ?? new URL('../public/price.json', import.meta.url).pathname;

  const current = parsePriceFile((await readText(target)) ?? '');
  const fresh = await fetchPrice();

  if (!fresh) {
    // 받아오지 못했을 때: 다른 주가 파일이 더 최근이면 그것을 씁니다.
    const fallbackText = fallbackPath ? await readText(fallbackPath) : null;
    const fallback = parsePriceFile(fallbackText ?? '');
    if (fallback && (!current || fallback.date > current.date)) {
      await writeFile(target, fallbackText);
      console.log(`주가를 받아오지 못해 저장소에 있던 값을 씁니다: ${won(fallback.priceWon)} (${fallback.date})`);
    } else {
      console.error('주가를 받아오지 못했습니다. 기존 값을 그대로 둡니다.');
    }
    process.exitCode = 1;
    return;
  }

  if (current && current.priceWon === fresh.priceWon && current.date === fresh.date) {
    console.log(`주가가 그대로입니다: ${won(fresh.priceWon)} (${fresh.date})`);
    return;
  }
  const data = { code: CODE, name: NAME, priceWon: fresh.priceWon, date: fresh.date, source: fresh.source, updatedAt: new Date().toISOString() };
  await writeFile(target, `${JSON.stringify(data, null, 2)}\n`);
  console.log(`주가를 갱신했습니다: ${won(fresh.priceWon)} (${fresh.date}, ${fresh.source})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
