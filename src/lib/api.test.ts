import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchCdi, fetchIpca, fetchYahoo, mergeHistory } from '../../scripts/quotes.mjs';
import { fetchCDI, fetchIPCA, fetchQuote } from './api';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

afterEach(() => vi.unstubAllGlobals());

describe('Yahoo (scripts/quotes.mjs)', () => {
  it('converte o histórico no fuso da B3, usa o ajustado e ignora pregões vazios', async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      json(200, {
        chart: {
          result: [{
            meta: { longName: 'Investo FTSE Global', gmtoffset: -10800 },
            // 13h UTC = 10h em Brasília; 2h UTC do dia 16 ainda é dia 15 em Brasília
            timestamp: [Date.UTC(2026, 9, 14, 13) / 1000, Date.UTC(2026, 9, 16, 2) / 1000, Date.UTC(2026, 9, 16, 13) / 1000, Date.UTC(2026, 9, 19, 13) / 1000],
            indicators: { quote: [{ close: [100, 105, null, 110] }], adjclose: [{ adjclose: [99, null, null, 110] }] },
          }],
        },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const q = await fetchYahoo('WRLD11');
    expect(String(fetchMock.mock.calls[0][0])).toContain('/chart/WRLD11.SA?range=10y&interval=1d');
    expect(q.points.map((p) => p.date)).toEqual(['2026-10-14', '2026-10-15', '2026-10-19']);
    expect(q.points[0].adj).toBe(99);
    expect(q.points[1].adj).toBe(105);
    expect(q.price).toBe(110);
    expect(q.changePct).toBeCloseTo(110 / 105 - 1, 10);
    expect(q.name).toBe('Investo FTSE Global');
  });

  it('completa o último pregão pelo meta quando o candle diário ainda não saiu', async () => {
    const day = (d: number) => Date.UTC(2026, 10, d, 13) / 1000;
    const body = (marketDay: number) => ({
      chart: {
        result: [{
          // fechamento de 09/11 às 18h15 de Brasília
          meta: { gmtoffset: -10800, regularMarketPrice: 155.65, regularMarketTime: Date.UTC(2026, 10, marketDay, 21, 15) / 1000 },
          timestamp: [day(5), day(6)],
          indicators: { quote: [{ close: [150, 151.6] }], adjclose: [{ adjclose: [150, 151.6] }] },
        }],
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => json(200, body(9))));
    const q = await fetchYahoo('WRLD11');
    expect(q.points.map((p) => p.date)).toEqual(['2026-11-05', '2026-11-06', '2026-11-09']);
    expect(q.price).toBe(155.65);
    expect(q.points[2].adj).toBe(155.65);
    expect(q.changePct).toBeCloseTo(155.65 / 151.6 - 1, 10);

    // meta do mesmo dia do último candle: nada muda
    vi.stubGlobal('fetch', vi.fn(async () => json(200, body(6))));
    expect((await fetchYahoo('WRLD11')).points.map((p) => p.date)).toEqual(['2026-11-05', '2026-11-06']);
  });

  it('mostra a mensagem do Yahoo quando o ticker não existe', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(404, { chart: { result: null, error: { description: 'No data found, symbol may be delisted' } } })));
    await expect(fetchYahoo('XXXX11')).rejects.toThrow('No data found');
  });
});

describe('histórico oficial (data/history)', () => {
  it('vale nas datas que cobre; o Yahoo completa só depois', () => {
    const yahoo = {
      ticker: 'B5P211',
      points: [
        { date: '2025-10-24', close: 99.42, adj: 99.42 },
        { date: '2025-10-27', close: 71.25, adj: 71.25 },
        { date: '2025-10-28', close: 71.25, adj: 71.25 },
        { date: '2025-10-29', close: 100, adj: 100 },
      ],
      price: 100,
      changePct: 0.4,
    };
    const q = mergeHistory(yahoo, [['2025-10-27', 99.59], ['2025-10-24', 99.4], ['2025-10-28', 99.7]]);
    expect(q.points.map((p) => [p.date, p.close])).toEqual([['2025-10-24', 99.4], ['2025-10-27', 99.59], ['2025-10-28', 99.7], ['2025-10-29', 100]]);
    expect(q.price).toBe(100);
    expect(q.changePct).toBeCloseTo(100 / 99.7 - 1, 10);
    expect(mergeHistory(yahoo, null)).toBe(yahoo);
  });
});

describe('cotações publicadas', () => {
  it('lê quotes/<TICKER>.json do próprio site', async () => {
    const q = { ticker: 'B5P211', points: [{ date: '2026-10-16', close: 120, adj: 120 }], price: 120, changePct: null };
    const fetchMock = vi.fn(async (_url: string) => json(200, q));
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchQuote('B5P211')).toEqual(q);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/quotes\/B5P211\.json$/);
  });

  it('explica como incluir um ticker que não foi publicado', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>404</html>', { status: 404 })));
    await expect(fetchQuote('PETR4')).rejects.toThrow('PETR4: cotação não publicada (inclua o ticker em tickers.txt');
  });
});

describe('CDI e IPCA (scripts/quotes.mjs)', () => {
  it('lê o CDI diário do Ipeadata e o IPCA mensal do IBGE em fração', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('ipeadata')) {
        return json(200, { value: [
          { VALDATA: '2009-12-30T00:00:00-03:00', VALVALOR: 0.03 },
          { VALDATA: '2026-10-02T00:00:00-03:00', VALVALOR: 0.055131 },
          { VALDATA: '2026-10-01T00:00:00-03:00', VALVALOR: 0.055131 },
        ] });
      }
      return json(200, [{ D3C: '197912', V: '...' }, { D3C: '202608', V: '0.35' }, { D3C: '202609', V: '-' }]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const cdi = await fetchCdi();
    expect(cdi.map((c) => c.date)).toEqual(['2026-10-01', '2026-10-02']);
    expect(cdi[0].rate).toBeCloseTo(0.00055131, 12);
    const ipca = await fetchIpca();
    expect(ipca.map((r) => r.month)).toEqual(['2026-08']);
    expect(ipca[0].rate).toBeCloseTo(0.0035, 12);
  });

  it('usa o Banco Central quando Ipeadata e IBGE recusam', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('ipeadata') || url.includes('ibge')) return json(404, {});
      if (url.includes('sgs.12/')) {
        // consultas em janelas de 10 anos; a última traz os dias recentes
        return url.includes('dataFinal=31/12/2018')
          ? json(200, [{ data: '30/12/2009', valor: '0.03' }])
          : json(200, [{ data: '02/10/2026', valor: '0.055131' }, { data: '01/10/2026', valor: '0.055131' }]);
      }
      return json(200, [{ data: '01/08/2026', valor: '0.35' }]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const cdi = await fetchCdi();
    expect(cdi.map((c) => c.date)).toEqual(['2026-10-01', '2026-10-02']);
    expect(cdi[0].rate).toBeCloseTo(0.00055131, 12);
    expect(fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.includes('sgs.12/'))[0])
      .toContain('dataInicial=01/01/2010&dataFinal=31/12/2018');
    const ipca = await fetchIpca();
    expect(ipca.map((r) => r.month)).toEqual(['2026-08']);
    expect(ipca[0].rate).toBeCloseTo(0.0035, 12);
  });

  it('junta os erros quando todas as fontes falham', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => json(404, {})));
    await expect(fetchCdi()).rejects.toThrow('Ipeadata: erro 404 no Ipeadata; Banco Central: erro 404 no Banco Central');
  });
});

describe('índices publicados', () => {
  it('filtra a partir da data pedida', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url.endsWith('rates/cdi.json')
        ? json(200, [{ date: '2026-09-30', rate: 0.0005 }, { date: '2026-10-01', rate: 0.0005 }])
        : json(200, [{ month: '2026-07', rate: 0.001 }, { month: '2026-08', rate: 0.0035 }]),
    ));
    expect((await fetchCDI('2026-10-01')).map((c) => c.date)).toEqual(['2026-10-01']);
    expect((await fetchIPCA('2026-08-20')).map((c) => c.month)).toEqual(['2026-08']);
  });

  it('repassa o erro da fonte', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(404, { message: 'erro 500 no Ipeadata' })));
    await expect(fetchCDI('2026-10-01')).rejects.toThrow('erro 500 no Ipeadata');
  });
});
