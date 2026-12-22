# MarketData

A small Go service that follows the exchange's public market data for the coins MetaTradeX shows and
serves it to the app:

- the **frontend** gets each market's order book (grouped into price steps), recent trades and 24 h ticker
  as a Server-Sent Events stream;
- the **Spring Boot backend** gets quotes (best bid / ask, last price) to fill market orders at.

One upstream connection per market is shared by every viewer; a market is followed from its first viewer
until a minute after its last one leaves. Standard library only (its WebSocket client is in
`internal/wsclient`).

## Run

```bash
go run .
```

| Variable          | Default                              |                                   |
| ----------------- | ------------------------------------ | --------------------------------- |
| `ADDR`            | `:8095`                              | listen address                    |
| `ALLOWED_ORIGINS` | `http://localhost:5173`              | browser origins, comma-separated  |
| `BYBIT_REST`      | `https://api.bybit.com`              | public REST base                  |
| `BYBIT_WS`        | `wss://stream.bybit.com/v5/public`   | public stream base                |
| `MAX_MARKETS`     | `32`                                 | markets followed at once          |
| `MAX_STREAMS`     | `512`                                | open client streams               |

## API

| Route | |
| --- | --- |
| `GET /v1/resolve?base=BTC` | the coin's USDT market: the perpetual if listed, else spot |
| `GET /v1/quote?base=BTC` (or `?category=linear&symbol=BTCUSDT`) | `{bid, ask, last, ts, live}`; live = from the followed book, else one REST read |
| `GET /v1/stream?category=linear&symbol=BTCUSDT&group=10` | SSE events `meta`, `status`, `book`, `trades`, `ticker` |
| `GET /healthz` | `ok` |

`group` is the book's price step in ticks (1 to 100000). Bids round down to their step and asks up, so the
grouped book never crosses. Each `book` event carries 30 levels a side and the real (ungrouped) best bid and
ask, at most every 100 ms.

## Test

```bash
go test ./...
```
