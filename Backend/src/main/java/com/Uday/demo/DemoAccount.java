package com.Uday.demo;

import com.Uday.model.User;
import com.fasterxml.jackson.annotation.JsonIgnore;
import jakarta.persistence.*;
import lombok.Getter;
import lombok.Setter;

import java.math.BigDecimal;
import java.time.Instant;

/** A user's demo trading account: play USDT, traded at live prices, never sent to an exchange. */
@Entity
@Table(name = "demo_account")
@Getter
@Setter
public class DemoAccount {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @JsonIgnore
    @OneToOne(optional = false)
    @JoinColumn(name = "user_id", nullable = false, unique = true)
    private User user;

    /** The USDT wallet balance: realised profit and loss and fees are settled here. */
    @Column(nullable = false, precision = 30, scale = 10)
    private BigDecimal balance;

    private Instant createdAt;

    private Instant resetAt;
}
