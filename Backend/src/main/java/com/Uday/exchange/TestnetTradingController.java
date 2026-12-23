package com.Uday.exchange;

import com.Uday.model.User;
import com.Uday.service.UserService;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

import java.util.List;
import java.util.Map;

/**
 * The signed-in user's exchange testnet account:
 *   GET/PUT/DELETE /api/exchange/testnet        the connected key (masked), connect, disconnect
 *   GET  /api/exchange/testnet/balance          wallet balance
 *   GET  /api/exchange/testnet/positions        open perpetual positions (?symbol=)
 *   GET  /api/exchange/testnet/orders           order history (?category=linear|spot&symbol=)
 *   POST /api/exchange/testnet/orders           a market order
 * Errors answer { "message": "..." } with the reason, for the page to show.
 */
@RestController
@RequestMapping("/api/exchange/testnet")
public class TestnetTradingController {

    private final TestnetTradingService testnet;
    private final UserService users;

    public TestnetTradingController(TestnetTradingService testnet, UserService users) {
        this.testnet = testnet;
        this.users = users;
    }

    @GetMapping
    public Map<String, Object> status(@RequestHeader("Authorization") String jwt) throws Exception {
        return testnet.status(user(jwt));
    }

    @PutMapping
    public Map<String, Object> connect(@RequestHeader("Authorization") String jwt,
                                       @RequestBody TestnetTradingService.ConnectRequest req) throws Exception {
        return testnet.connect(user(jwt), req);
    }

    @DeleteMapping
    public Map<String, Object> disconnect(@RequestHeader("Authorization") String jwt) throws Exception {
        return testnet.disconnect(user(jwt));
    }

    @GetMapping("/balance")
    public Map<String, Object> balance(@RequestHeader("Authorization") String jwt) throws Exception {
        return testnet.balance(user(jwt));
    }

    @GetMapping("/positions")
    public List<Map<String, Object>> positions(@RequestHeader("Authorization") String jwt,
                                               @RequestParam(required = false) String symbol) throws Exception {
        return testnet.positions(user(jwt), symbol);
    }

    @GetMapping("/orders")
    public List<Map<String, Object>> orders(@RequestHeader("Authorization") String jwt,
                                            @RequestParam(defaultValue = "linear") String category,
                                            @RequestParam(required = false) String symbol) throws Exception {
        return testnet.orders(user(jwt), category, symbol);
    }

    @PostMapping("/orders")
    public Map<String, Object> placeOrder(@RequestHeader("Authorization") String jwt,
                                          @RequestBody TestnetTradingService.OrderRequest req) throws Exception {
        return testnet.placeOrder(user(jwt), req);
    }

    @ExceptionHandler(ResponseStatusException.class)
    public ResponseEntity<Map<String, String>> refused(ResponseStatusException e) {
        return ResponseEntity.status(e.getStatusCode()).body(Map.of("message", e.getReason() == null ? "Request failed" : e.getReason()));
    }

    private User user(String jwt) throws Exception {
        return users.findUserProfileByJwt(jwt);
    }
}
