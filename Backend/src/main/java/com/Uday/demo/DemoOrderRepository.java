package com.Uday.demo;

import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.JpaRepository;

import java.util.List;

public interface DemoOrderRepository extends JpaRepository<DemoOrder, Long> {

    List<DemoOrder> findByUserIdAndCategoryAndSymbolOrderByIdDesc(Long userId, String category, String symbol, Pageable page);

    List<DemoOrder> findByUserIdAndCategoryOrderByIdDesc(Long userId, String category, Pageable page);

    void deleteByUserId(Long userId);
}
