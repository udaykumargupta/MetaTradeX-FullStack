package com.Uday.demo;

import org.springframework.data.jpa.repository.JpaRepository;

import java.util.List;
import java.util.Optional;

public interface DemoPositionRepository extends JpaRepository<DemoPosition, Long> {

    List<DemoPosition> findByUserIdOrderByIdAsc(Long userId);

    Optional<DemoPosition> findByUserIdAndCategoryAndSymbol(Long userId, String category, String symbol);

    void deleteByUserId(Long userId);
}
