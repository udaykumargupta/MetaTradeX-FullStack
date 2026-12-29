package com.Uday.service;

import com.Uday.model.Coin;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

class CoinSparklineTest {

    @Test
    void theMarketsListKeepsTheSparklineAndSevenDayChange() throws Exception {
        Coin c = new ObjectMapper().readValue(
                "{\"id\":\"bitcoin\",\"symbol\":\"btc\",\"sparkline_in_7d\":{\"price\":[1.5,2.5,3.5]},\"price_change_percentage_7d_in_currency\":-2.25,\"ath\":1}",
                Coin.class);
        assertEquals(List.of(1.5, 2.5, 3.5), c.getSparklineIn7d().price());
        assertEquals(-2.25, c.getPriceChangePercentage7d());
        String json = new ObjectMapper().writeValueAsString(c);
        assertTrue(json.contains("\"sparkline_in_7d\":{\"price\":[1.5,2.5,3.5]}"), json);
    }

    @Test
    void thinningKeepsTheFirstAndLatestPointsAndAtMostMax() {
        List<Double> hourly = new ArrayList<>();
        for (int i = 0; i < 168; i++) {
            hourly.add((double) i);
        }
        Coin.Sparkline thin = CoinServiceImp.thin(new Coin.Sparkline(hourly), 42);
        assertEquals(42, thin.price().size());
        assertEquals(0.0, thin.price().get(0));
        assertEquals(167.0, thin.price().get(41));
        assertSame(null, CoinServiceImp.thin(null, 42));
        Coin.Sparkline few = new Coin.Sparkline(List.of(1.0, 2.0));
        assertSame(few, CoinServiceImp.thin(few, 42));
    }
}
