package com.Uday.service;

import com.Uday.domain.OrderType;
import com.Uday.model.Coin;

/**
 * Live prices from the MarketData service (../MarketData): the price a market order fills at.
 */
public interface MarketPriceService {

    /**
     * The best ask for a buy or the best bid for a sell on the coin's USDT market, or null when the service
     * has no market for the coin or cannot be reached (the caller then keeps the coin's CoinGecko price).
     */
    Double fillPrice(Coin coin, OrderType orderType);
}
