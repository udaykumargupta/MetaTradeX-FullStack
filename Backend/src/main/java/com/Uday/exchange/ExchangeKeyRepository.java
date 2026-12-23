package com.Uday.exchange;

import org.springframework.data.jpa.repository.JpaRepository;

import java.util.Optional;

public interface ExchangeKeyRepository extends JpaRepository<ExchangeKey, Long> {

    Optional<ExchangeKey> findByUserId(Long userId);
}
