# Measurements

Every optimisation here has a number next to it, measured on this machine
(Windows, QGIS 4.4.0, an idle instance, median of 15 unless stated). Numbers that
were not worth chasing are recorded too, so nobody re-opens them by instinct.

## Kept, because the gain was measurable

| Change | Before | After | Gain |
|---|---|---|---|
| Event-driven wake instead of the 50 ms poll tick | `status` 65.1 ms | 7.7 ms | 8.5× |
| Write lease folded into the same request | one write 194.3 ms (3 round trips) | 6.7 ms | 29× |
| Compact JSON for every tool result | 200-row payload 24,519 chars | 14,503 chars | −40.8% |
| Async shard pool, 4 shards × 1.5 s | `max_workers=1` 6.11 s | `max_workers=4` 1.70 s | 3.59× |
| `plan` + `resume` on a finished group | re-runs every shard | `{tasks:[], skipped:[a,b,c]}` | full skip |

Raw numbers behind the first two were taken by driving `/api/cmd` directly
(python, N=20): `status` 65.1 ms, `acquire+status+release` 194.3 ms, then the
same after the change: 7.7 ms and 6.7 ms.

## Under load (2026-12-04, `stress_qgis.py`)

Straight at the plugin endpoints (not through the tool layer), one QGIS 4.4.0
instance on this laptop:

| scenario | shape | errors | result |
| --- | --- | --- | --- |
| `S1` sequential status | 300 × `POST /api/cmd {"type":"status"}` | 0 | p50 **8.5 ms**, p95 31.1, max 93.6 |
| `S2` parallel pyeval | 12 threads × 25 calls | 0 | **210.9 rps**, p50 33.0 ms, max 539.9 |
| `S3` big layer | 50 000 points into a memory layer | 0 | built; then 1 000-row reads p50 5.8 ms |
| `S4` layout export | 10 layouts × PNG 96 dpi | 0 | p50 **81.9 ms**, max 152.2 |
| `S5` shard pool | 16 × 0.4 s across 8 workers | 0 | every shard `done` |
| `S6` failing calls | 100 bad snippets + 2 over-budget | 0 | instance healthy afterwards |
| `S7` write lease | acquire → busy → release → acquire | 0 | `ok/held/owner/ttl_s` all correct |

The lesson was not "it is slow" — the instance held 210 rps of Python with the
main thread free. Everything found under load was a contract defect: a batch
that half-applied, a `NameError` that killed every `add_item` except tables, a
busy instance that got blacklisted into starting a second QGIS.

## Prelude caching (2026-12-21)

The tools send a 17.7 KB static PyQGIS prelude with every `execute_qgis_sync`
call. The plugin now caches that prelude after the first call (signature is the
cached text; only the per-call `P = ...` line is prepended), so the body is no
longer recompiled on the GUI thread. Direct HTTP `/api/pyeval` measurements on
one QGIS 4.4.0 headless instance, 20 calls with the same prelude and varying
`P`:

| version | median | min | max |
| --- | --- | --- | --- |
| before cache | 26.26 ms | - | - |
| cached prelude | **12.97 ms** | 10.42 ms | 47.18 ms |
| plain pyeval (no prelude) | 15.6 ms | 5.58 ms | 30.71 ms |

The same call path now also forwards the write lease on `/api/pyeval` (verified
separately: a second owner returned `lock_busy` while the first held it).

## Rejected, because the gain was not worth the risk

- **Dropping the pre-call `/api/health` probe.** It costs 3.1 ms of a ~10 ms
  call (≈25%), which looks tempting, but it is also the thing that turns "the
  instance died" into an immediate, named error instead of a timeout. A stale
  registry entry after Windows recycles a pid is exactly how that failure used to
  appear. The cheaper fix was dropping registries whose heartbeat is older than
  15 s, not removing the probe.
- **Caching the layer list across calls.** `GET /api/status` is 5.7 ms and would
  be cacheable, but every write can invalidate it (`create`, `remove`, `add`
  with `paths[]`, Processing outputs), and a stale layer list has already caused
  "the project has no layers" reports. Not worth 5 ms.
- **Trimming tool descriptions to buy tokens** was measured at −17.6% of the
  description text (≈300 tokens/request) and kept, but only after a zero-failure
  probe: the first attempt at cutting aliases (`label_field`, `layout_name`)
  raised the failure rate instead. See `docs/DETAIL.md`.

## How to re-measure

The plugin exposes the same three endpoints the client uses, so a timing script
only needs the registry file:

```python
reg = json.load(open(glob(~/.qgis-live/*-dsh_qgis_driver.json)[0]))
# GET /api/health, GET /api/status, POST /api/cmd {"type":"status"}, POST /api/pyeval
```

For the shard pool, `POST /api/pyeval_group {"tasks":[{"name","code"}],"max_workers":N}`
and poll `/api/tasks/<id>` — the wall time of four 1.5 s sleeps is the whole
measurement.
