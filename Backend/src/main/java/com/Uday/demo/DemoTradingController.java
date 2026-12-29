package com.Uday.demo;

import com.Uday.model.User;
import com.Uday.service.UserService;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

import java.util.List;
import java.util.Map;

/**
 * The signed-in user's demo trading account (play USDT, live prices, nothing sent to an exchange):
 *   GET  /api/exchange/demo/balance     balances (created with 10,000 USDT on first use)
 *   GET  /api/exchange/demo/positions   open perpetual positions (?symbol=)
 *   GET  /api/exchange/demo/orders      order history (?category=linear|spot&symbol=)
 *   POST /api/exchange/demo/orders      a market order, answered with the filled (or rejected) order
 *   POST /api/exchange/demo/reset       back to the starting balance
 * The answers have the same shape as the testnet account's. Errors answer { "message": "..." }.
 */
@RestController
@RequestMapping("/api/exchange/demo")
public class DemoTradingController {

    private final DemoTradingService demo;
    private final UserService users;

    public DemoTradingController(DemoTradingService demo, UserService users) {
        this.demo = demo;
        this.users = users;
    }

    @GetMapping("/balance")
    public Map<String, Object> balance(@RequestHeader("Authorization") String jwt) throws Exception {
        return demo.balance(user(jwt));
    }

    @GetMapping("/positions")
    public List<Map<String, Object>> positions(@RequestHeader("Authorization") String jwt,
                                               @RequestParam(required = false) String symbol) throws Exception {
        return demo.positions(user(jwt), symbol);
    }

    @GetMapping("/orders")
    public List<Map<String, Object>> orders(@RequestHeader("Authorization") String jwt,
                                            @RequestParam(defaultValue = "linear") String category,
                                            @RequestParam(required = false) String symbol) throws Exception {
        return demo.orders(user(jwt), category, symbol);
    }

    @PostMapping("/orders")
    public Map<String, Object> placeOrder(@RequestHeader("Authorization") String jwt,
                                          @RequestBody DemoTradingService.OrderRequest req) throws Exception {
        return demo.placeOrder(user(jwt), req);
    }

    @PostMapping("/reset")
    public Map<String, Object> reset(@RequestHeader("Authorization") String jwt) throws Exception {
        return demo.reset(user(jwt));
    }

    @ExceptionHandler(ResponseStatusException.class)
    public ResponseEntity<Map<String, String>> refused(ResponseStatusException e) {
        return ResponseEntity.status(e.getStatusCode()).body(Map.of("message", e.getReason() == null ? "Request failed" : e.getReason()));
    }

    private User user(String jwt) throws Exception {
        return users.findUserProfileByJwt(jwt);
    }
}
