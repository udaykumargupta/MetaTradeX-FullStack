# MetaTradeX

MetaTradeX is a cryptocurrency trading platform designed to allow users to buy and sell a variety of crypto coins seamlessly. The platform offers a user-friendly interface, real-time market data, and powerful trading tools to help both novice and experienced traders execute transactions efficiently. With a focus on security, speed, and reliability, MetaTradeX provides a comprehensive environment for crypto enthusiasts to manage their digital assets and stay ahead of market trends.

Live Project link:-https://metatradex.vercel.app/

## Comprehensive Feature Set

### AI Chat Bot
Leverage our AI Chat Bot, designed to handle crypto-related queries such as cryptocurrency values and market data using the Gemini API and CoinGecko API for real-time information.

### Live Cryptocurrency Data
Access dynamic live data for cryptocurrencies, including:
- **Current Price:** Real-time updates on coin prices.
- **Price Change (Last 24 Hours):** Track daily fluctuations in price.
- **Market Cap:** Up-to-date market capitalization figures.
- **Volume (Last 24 Hours):** Monitor trading volume over the past day.
- **Circulating Supply:** Current amount of coins available in circulation.
- **Total Supply:** Total number of coins that will ever exist.
- **Dynamic Price Change Graph:** Visual representation of price changes over time, helping users to analyze trends.

### Buy & Sell Crypto
Facilitate smooth crypto transactions with a user-friendly buy and sell interface, supporting a wide array of cryptocurrencies.

### Demo Trading
Practise spot and perpetual futures trading with 10,000 play USDT at live market prices, from the same trade screen:
- **Spot / Futures switch:** trade a coin's spot market or its USDT perpetual.
- **Limit and market orders:** a market order fills at the live best ask (buy) or best bid (sell); a limit order waits
  in Open Orders until the price reaches it, then fills at its own price with the maker fee. Post-only and
  reduce-only are supported, and clicking a price in the order book puts it in the order form.
- **Long and short with leverage:** 1x to 50x, with initial margin, maker and taker fees, and an estimated
  liquidation price. Open orders hold margin like on an exchange, so the available balance reflects them.
- **Take profit / stop loss:** set on a position or attached to an order; they close the whole position when the
  last price reaches them.
- **Positions, open orders, holdings and history:** live P&L, TP/SL editing, Market and Limit close, cancel or cancel
  all, spot coins locked by sell orders, and the order history with order type, fees and realised P&L.
- **Reset:** back to 10,000 USDT at any time.

Orders are matched by the MetaTradeX backend, where a background matcher checks resting orders, TP/SL and
liquidations every second. Nothing is ever sent to an exchange.

### Portfolio Management
Equip your users with robust portfolio management tools to monitor investments and track performance.

### Advanced Wallet Functionality
- **Wallet to Wallet Transfer:** Securely transfer funds between wallets.
- **Withdrawal to Bank Account:** Directly withdraw funds to bank accounts.
- **Add Balance to Wallet:** Easily top up wallet balances.

### Transaction History
- **Withdrawal History:** View and track past withdrawals.
- **Wallet History:** Access detailed logs of all wallet transactions.
- **Search Coin:** Effortlessly search for any cryptocurrency, providing users with essential information for informed trading decisions.

### Robust Authentication and Security
Ensure top-notch security with features like:
- **JWT Token Authentication:** Secure user authentication using JSON Web Tokens for enhanced security.
- **Login & Register:** Simple and secure user authentication.
- **Two-Factor Authentication:** Extra layer of security for user accounts.
- **Forgot Password:** Easy password recovery process.

## Technology Stack

### Backend
- **Framework:** Spring Boot
- **Database:** PostgreSQL
- **Security:** Spring Security
- **Email:** Java Mail Sender

### Frontend
- **Framework:** React
- **CSS Framework:** Tailwind CSS
- **State Management:** Redux
- **HTTP Client:** Axios
- **Routing:** React-Router-Dom
- **UI Components:** Shadcn UI
  
### Deployment & Infrastructure
-**Containerization:** Docker
-**Container Registry:** Docker Hub
-**Backend Hosting:** Render/Railway.app
-**Frontend Hosting:** Netlify/vercel.app
-**Database Hosting:** Neon (PostgreSQL)/ Railway.app (mySQL)

### Payment Gateways
- Razorpay
- Stripe

### APIs
- Gemini API
- CoinGecko API
