package com.Uday.service;

import com.Uday.domain.OrderType;
import com.Uday.model.Coin;
import com.fasterxml.jackson.databind.JsonNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.util.UriComponentsBuilder;

@Service
public class MarketPriceServiceImpl implements MarketPriceService {

    private static final Logger log = LoggerFactory.getLogger(MarketPriceServiceImpl.class);

    private final RestTemplate restTemplate;
    private final String baseUrl;

    @Autowired
    public MarketPriceServiceImpl(@Value("${marketdata.url}") String baseUrl) {
        this(quickRestTemplate(), baseUrl);
    }

    MarketPriceServiceImpl(RestTemplate restTemplate, String baseUrl) {
        this.restTemplate = restTemplate;
        this.baseUrl = baseUrl.replaceAll("/+$", "");
    }

    // An order waits on this call, so it gives up quickly and the order falls back to the CoinGecko price.
    private static RestTemplate quickRestTemplate() {
        SimpleClientHttpRequestFactory factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout(2000);
        factory.setReadTimeout(3000);
        return new RestTemplate(factory);
    }

    @Override
    public Double fillPrice(Coin coin, OrderType orderType) {
        if (coin == null || coin.getSymbol() == null || coin.getSymbol().isBlank() || orderType == null) {
            return null;
        }
        String url = UriComponentsBuilder.fromHttpUrl(baseUrl + "/v1/quote")
                .queryParam("base", coin.getSymbol())
                .toUriString();
        try {
            JsonNode quote = restTemplate.getForObject(url, JsonNode.class);
            if (quote == null) {
                return null;
            }
            String side = orderType == OrderType.BUY ? "ask" : "bid";
            double price = Double.parseDouble(quote.path(side).asText(""));
            return price > 0 && Double.isFinite(price) ? price : null;
        } catch (RestClientException | NumberFormatException e) {
            log.warn("no live {} price for {}: {}", orderType, coin.getSymbol(), e.getMessage());
            return null;
        }
    }
}
