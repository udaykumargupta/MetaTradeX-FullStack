package com.Uday.exchange;

import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

/** The exchange refused a request (retCode != 0); answered to the browser as a 400 with the exchange's reason. */
public class BybitException extends ResponseStatusException {

    private final int retCode;

    public BybitException(int retCode, String retMsg) {
        super(HttpStatus.BAD_REQUEST, "Bybit testnet: " + retMsg);
        this.retCode = retCode;
    }

    public int getRetCode() {
        return retCode;
    }
}
