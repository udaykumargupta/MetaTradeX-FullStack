//! The demo account's constants and number rules (the static helpers of `DemoTradingService.java`): fees,
//! leverage limits, `scaled` / `divide` (10 decimals, HALF_UP), the liquidation price, profit and loss, and the
//! text helpers (`str`, `money`, `fmt`) the JSON and the messages use. Also a parser that reads numbers the way
//! Java's `new BigDecimal(String)` does (signs, `.5`, `5.`, exponents).

use std::str::FromStr;

use rust_decimal::{Decimal, RoundingStrategy};

use crate::format;

/// Every new (or reset) account starts with 10,000 play USDT.
pub fn starting_balance() -> Decimal {
    Decimal::new(10_000, 0)
}

/// Perpetual taker fee: 0.055%.
pub fn perp_fee() -> Decimal {
    Decimal::new(55, 5)
}

/// Perpetual maker fee: 0.02%.
pub fn perp_maker_fee() -> Decimal {
    Decimal::new(2, 4)
}

/// Spot fee (taker and maker): 0.1%.
pub fn spot_fee() -> Decimal {
    Decimal::new(1, 3)
}

/// Maintenance margin rate: 0.5%.
pub fn maintenance() -> Decimal {
    Decimal::new(5, 3)
}

/// A limit buy may be at most 10% above the last price.
pub fn band_up() -> Decimal {
    Decimal::new(110, 2)
}

/// A limit sell may be at most 10% below the last price.
pub fn band_down() -> Decimal {
    Decimal::new(90, 2)
}

pub const DEFAULT_LEVERAGE: i32 = 10;
pub const MAX_LEVERAGE: i32 = 50;

pub const NEW: &str = "New";
pub const FILLED: &str = "Filled";
pub const CANCELLED: &str = "Cancelled";
pub const REJECTED: &str = "Rejected";
pub const GTC: &str = "GTC";
pub const POST_ONLY: &str = "PostOnly";
pub const BUY: &str = "Buy";
pub const SELL: &str = "Sell";
pub const SIDES: [&str; 2] = [BUY, SELL];

/// Decimals of the stored amounts (numeric(30,10)).
pub const SCALE: u32 = 10;
/// How many history rows a read answers.
pub const HISTORY: i64 = 30;
/// How many open orders a read answers.
pub const OPEN_LIST: usize = 50;

/// `v.setScale(10, HALF_UP)`.
pub fn scaled(v: Decimal) -> Decimal {
    format::scale_half_up(v, SCALE)
}

/// `v.divide(by, 10, HALF_UP)`.
pub fn divide(v: Decimal, by: i32) -> Decimal {
    if by == 0 {
        return Decimal::ZERO;
    }
    scaled(v / Decimal::from(by))
}

/// `stripTrailingZeros().toPlainString()`.
pub fn str_of(v: Decimal) -> String {
    format::plain(v)
}

/// `str(v)`, or "0" for none.
pub fn or_zero(v: Option<Decimal>) -> String {
    match v {
        Some(d) => str_of(d),
        None => "0".to_string(),
    }
}

/// 4 decimals, HALF_UP, plain.
pub fn money(v: Decimal) -> String {
    format::money(v)
}

/// A price for a message, like Java's `DecimalFormat("#,##0.##########")` in the US locale: "52,976.6".
pub fn fmt(v: Decimal) -> String {
    let rounded = v
        .round_dp_with_strategy(10, RoundingStrategy::MidpointNearestEven)
        .normalize();
    let text = if rounded.is_zero() {
        "0".to_string()
    } else {
        rounded.to_string()
    };
    let (negative, body) = match text.strip_prefix('-') {
        Some(rest) => (true, rest.to_string()),
        None => (false, text.clone()),
    };
    let (int_part, frac_part) = match body.split_once('.') {
        Some((i, f)) => (i.to_string(), Some(f.to_string())),
        None => (body.clone(), None),
    };
    let digits: Vec<char> = int_part.chars().collect();
    let mut grouped = String::new();
    for (i, c) in digits.iter().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(*c);
    }
    let mut out = String::new();
    if negative {
        out.push('-');
    }
    out.push_str(&grouped);
    if let Some(f) = frac_part {
        if !f.is_empty() {
            out.push('.');
            out.push_str(&f);
        }
    }
    out
}

/// The number of digits before the decimal point (`precision() - scale()` of a Java BigDecimal, for v >= 1).
pub fn int_digits(v: Decimal) -> usize {
    let t = v.abs().trunc();
    if t.is_zero() {
        0
    } else {
        t.normalize().to_string().len()
    }
}

/// The decimals of a number written without trailing zeros (`stripTrailingZeros().scale()`, never below 0).
pub fn stripped_scale(v: Decimal) -> u32 {
    v.normalize().scale()
}

/// `BigDecimal.ONE.movePointLeft(n).toPlainString()`: "0.001" for 3, "1" for 0.
pub fn step_text(decimals: u32) -> String {
    Decimal::new(1, decimals.min(28)).to_string()
}

/// A number as Java's `new BigDecimal(String)` reads it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Num {
    /// A value Decimal can hold.
    Value(Decimal),
    /// A valid number with more than 28 digits before the point (far beyond what the columns hold).
    TooLarge { negative: bool },
}

/// Reads `raw` (already trimmed) like `new BigDecimal(raw)`: an optional sign, digits with at most one point
/// (".5" and "5." are fine), and an optional exponent ("1E+23"). `None` when it is not a number.
pub fn parse_number(raw: &str) -> Option<Num> {
    let bytes = raw.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    let mut i = 0usize;
    let mut negative = false;
    if bytes[0] == b'+' || bytes[0] == b'-' {
        negative = bytes[0] == b'-';
        i = 1;
    }
    let mut int_digits_text = String::new();
    let mut frac_digits_text = String::new();
    let mut seen_point = false;
    let mut any_digit = false;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_digit() {
            any_digit = true;
            if seen_point {
                frac_digits_text.push(b as char);
            } else {
                int_digits_text.push(b as char);
            }
            i += 1;
        } else if b == b'.' && !seen_point {
            seen_point = true;
            i += 1;
        } else {
            break;
        }
    }
    if !any_digit {
        return None;
    }
    let mut exponent: i64 = 0;
    if i < bytes.len() {
        if bytes[i] != b'e' && bytes[i] != b'E' {
            return None;
        }
        i += 1;
        let mut exp_negative = false;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
            exp_negative = bytes[i] == b'-';
            i += 1;
        }
        if i >= bytes.len() {
            return None;
        }
        let mut exp_value: i64 = 0;
        while i < bytes.len() {
            let b = bytes[i];
            if !b.is_ascii_digit() {
                return None;
            }
            exp_value = (exp_value * 10 + i64::from(b - b'0')).min(1_000_000_000);
            i += 1;
        }
        exponent = if exp_negative { -exp_value } else { exp_value };
    }

    // digits × 10^-(scale)
    let mut digits = format!("{int_digits_text}{frac_digits_text}");
    let mut scale: i64 = frac_digits_text.len() as i64 - exponent;
    let trimmed = digits.trim_start_matches('0').to_string();
    if trimmed.is_empty() {
        return Some(Num::Value(Decimal::ZERO));
    }
    digits = trimmed;
    let whole_digits = digits.len() as i64 - scale;
    if whole_digits > 28 {
        return Some(Num::TooLarge { negative });
    }
    if scale < 0 {
        for _ in 0..(-scale) {
            digits.push('0');
        }
        scale = 0;
    }
    // Too many digits for Decimal (28) or too many decimals: drop the last ones.
    while digits.len() > 28 || scale > 28 {
        if scale == 0 {
            return Some(Num::TooLarge { negative });
        }
        digits.pop();
        scale -= 1;
    }
    if digits.is_empty() {
        return Some(Num::Value(Decimal::ZERO));
    }
    let mantissa: i128 = digits.parse::<i128>().ok()?;
    let signed = if negative { -mantissa } else { mantissa };
    match Decimal::try_from_i128_with_scale(signed, scale as u32) {
        Ok(d) => Some(Num::Value(d)),
        Err(_) => Some(Num::TooLarge { negative }),
    }
}

/// A decimal read back from the database as text (`numeric::text`): trailing zeros of the fraction are
/// dropped first, so a numeric(30,10) value with 20 digits before the point still fits a Decimal.
pub fn parse_db_decimal(raw: &str) -> Option<Decimal> {
    let t = raw.trim();
    let t = if t.contains('.') {
        t.trim_end_matches('0').trim_end_matches('.')
    } else {
        t
    };
    if let Ok(d) = Decimal::from_str(t) {
        return Some(d);
    }
    match parse_number(t) {
        Some(Num::Value(d)) => Some(d),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    #[test]
    fn fmt_groups_thousands_and_drops_trailing_zeros() {
        assert_eq!(fmt(d("52976.60")), "52,976.6");
        assert_eq!(fmt(d("45250.0000000000")), "45,250");
        assert_eq!(fmt(d("50000")), "50,000");
        assert_eq!(fmt(d("999")), "999");
        assert_eq!(fmt(d("0.5")), "0.5");
        assert_eq!(fmt(d("0")), "0");
        assert_eq!(fmt(d("-1234567.25")), "-1,234,567.25");
        assert_eq!(fmt(d("1234567")), "1,234,567");
    }

    #[test]
    fn numbers_read_like_java_big_decimal() {
        assert_eq!(parse_number("0.1"), Some(Num::Value(d("0.1"))));
        assert_eq!(parse_number(".5"), Some(Num::Value(d("0.5"))));
        assert_eq!(parse_number("5."), Some(Num::Value(d("5"))));
        assert_eq!(parse_number("-1"), Some(Num::Value(d("-1"))));
        assert_eq!(parse_number("+2.50"), Some(Num::Value(d("2.50"))));
        assert_eq!(
            parse_number("1E+23"),
            Some(Num::Value(d("100000000000000000000000")))
        );
        assert_eq!(parse_number("15e-1"), Some(Num::Value(d("1.5"))));
        assert_eq!(
            parse_number("1e40"),
            Some(Num::TooLarge { negative: false })
        );
        assert_eq!(
            parse_number("-1e40"),
            Some(Num::TooLarge { negative: true })
        );
        assert_eq!(parse_number(""), None);
        assert_eq!(parse_number("."), None);
        assert_eq!(parse_number("abc"), None);
        assert_eq!(parse_number("1,000"), None);
        assert_eq!(parse_number("1e"), None);
        assert_eq!(parse_number("0x10"), None);
        assert_eq!(parse_number("0.000"), Some(Num::Value(Decimal::ZERO)));
    }

    #[test]
    fn digits_steps_and_scales() {
        assert_eq!(int_digits(d("100000000000000000000000")), 24);
        assert_eq!(int_digits(d("99999999999999999999")), 20);
        assert_eq!(int_digits(d("0.001")), 0);
        assert_eq!(int_digits(d("123.45")), 3);
        assert_eq!(stripped_scale(d("0.0600")), 2);
        assert_eq!(stripped_scale(d("100")), 0);
        assert_eq!(step_text(3), "0.001");
        assert_eq!(step_text(0), "1");
    }

    #[test]
    fn database_text_with_twenty_digits_fits() {
        assert_eq!(
            parse_db_decimal("99999999999999999999.0000000000"),
            Some(d("99999999999999999999"))
        );
        assert_eq!(parse_db_decimal("45250.0000000000"), Some(d("45250")));
        assert_eq!(parse_db_decimal("0.0000000000"), Some(Decimal::ZERO));
        assert_eq!(parse_db_decimal("-12.5000000000"), Some(d("-12.5")));
    }

    #[test]
    fn divide_and_scale_round_half_up() {
        assert_eq!(divide(d("5000"), 10), d("500"));
        assert_eq!(divide(d("1"), 3), d("0.3333333333"));
        assert_eq!(divide(d("2"), 3), d("0.6666666667"));
        assert_eq!(scaled(d("0.00000000005")), d("0.0000000001"));
    }
}
