package com.Uday.demo;

import jakarta.persistence.*;
import lombok.Getter;
import lombok.Setter;

import java.math.BigDecimal;
import java.time.Instant;

/**
 * A demo order: a market order as it was filled (or rejected), a limit order (resting while New, then Filled or
 * Cancelled), a position's take profit / stop loss close, or a liquidation. The columns added with limit orders
 * are nullable (old rows have none): null means none / false.
 */
@Entity
@Table(name = "demo_order", indexes = {@Index(columnList = "user_id, symbol"), @Index(columnList = "status")})
@Getter
@Setter
public class DemoOrder {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(name = "user_id", nullable = false)
    private Long userId;

    @Column(nullable = false, unique = true, length = 40)
    private String orderId;

    @Column(nullable = false, length = 8)
    private String category;

    @Column(nullable = false, length = 32)
    private String symbol;

    @Column(nullable = false, length = 4)
    private String side;

    /** Market, Limit, or Liquidation for a position closed at its liquidation price. */
    @Column(nullable = false, length = 16)
    private String orderType;

    @Column(nullable = false, precision = 30, scale = 10)
    private BigDecimal qty;

    @Column(nullable = false, precision = 30, scale = 10)
    private BigDecimal filledQty;

    @Column(precision = 30, scale = 10)
    private BigDecimal avgPrice;

    @Column(nullable = false, precision = 30, scale = 10)
    private BigDecimal value;

    @Column(nullable = false, precision = 30, scale = 10)
    private BigDecimal fee;

    @Column(nullable = false, precision = 30, scale = 10)
    private BigDecimal realisedPnl;

    /** New (a resting limit order), Filled, Cancelled or Rejected. */
    @Column(nullable = false, length = 12)
    private String status;

    @Column(length = 120)
    private String rejectReason;

    @Column(nullable = false)
    private Instant createdAt;

    /** When the status last changed (null on old rows: the creation time). */
    private Instant updatedAt;

    /** The limit price (null for market orders and liquidations). */
    @Column(precision = 30, scale = 10)
    private BigDecimal price;

    /** GTC or PostOnly for a limit order; null otherwise. */
    @Column(length = 8)
    private String timeInForce;

    private Boolean reduceOnly;

    /** The leverage a perpetual order opens with. */
    private Integer leverage;

    /** Take profit / stop loss the order sets on the position it leaves. */
    @Column(precision = 30, scale = 10)
    private BigDecimal takeProfit;

    @Column(precision = 30, scale = 10)
    private BigDecimal stopLoss;

    /** For a close made by a position's take profit or stop loss: TakeProfit or StopLoss, and its price. */
    @Column(length = 12)
    private String stopOrderType;

    @Column(precision = 30, scale = 10)
    private BigDecimal triggerPrice;
}
