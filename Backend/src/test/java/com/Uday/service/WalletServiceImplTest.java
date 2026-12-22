package com.Uday.service;

import com.Uday.model.User;
import com.Uday.model.Wallet;
import com.Uday.repository.WalletRepository;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import java.math.BigDecimal;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@ExtendWith(MockitoExtension.class)
class WalletServiceImplTest {

    @Mock private WalletRepository walletRepository;
    @InjectMocks private WalletServiceImpl service;

    private static Wallet wallet(long id, long balance) {
        Wallet w = new Wallet();
        w.setId(id);
        w.setBalance(BigDecimal.valueOf(balance));
        return w;
    }

    private Wallet senderWith(long balance) {
        User sender = new User();
        sender.setId(1L);
        Wallet w = wallet(10, balance);
        when(walletRepository.findByUserId(1L)).thenReturn(w);
        return w;
    }

    @Test
    void transferMovesTheAmount() throws Exception {
        Wallet from = senderWith(100);
        Wallet to = wallet(20, 5);
        User sender = new User();
        sender.setId(1L);

        service.walletToWalletTransfer(sender, to, 40L);
        assertEquals(0, BigDecimal.valueOf(60).compareTo(from.getBalance()));
        assertEquals(0, BigDecimal.valueOf(45).compareTo(to.getBalance()));
    }

    @Test
    void zeroOrNegativeAmountsAreRefused() {
        User sender = new User();
        sender.setId(1L);
        Wallet to = wallet(20, 5);
        for (Long amount : new Long[]{0L, -50L, null}) {
            ResponseStatusException e = assertThrows(ResponseStatusException.class,
                    () -> service.walletToWalletTransfer(sender, to, amount));
            assertEquals(HttpStatus.BAD_REQUEST, e.getStatusCode());
        }
        verify(walletRepository, never()).save(any());
    }

    @Test
    void transferToYourOwnWalletIsRefused() {
        Wallet own = senderWith(100);
        User sender = new User();
        sender.setId(1L);
        assertThrows(ResponseStatusException.class, () -> service.walletToWalletTransfer(sender, own, 10L));
        verify(walletRepository, never()).save(any());
    }
}
