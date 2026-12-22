import { Avatar, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { BookmarkFilledIcon } from "@radix-ui/react-icons";
import { BookmarkIcon, DotIcon } from "lucide-react";
import React, { useEffect, useState } from "react";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import TradingForm from "./TradingForm";
import CoinChart from "@/components/CoinChart";
import useLivePrice from "@/hooks/useLivePrice";
import { formatPrice } from "@/lib/chartMarket";
import { useDispatch, useSelector } from "react-redux";
import { useParams } from "react-router-dom";
import { fetchCoinDetails } from "@/State/Coin/Action";
import { addItemToWatchlist, getUserWatchlist } from "@/State/Watchlist/Action";
import { existInWatchlist } from "@/utils/existInWatchlist";

const StockDetails = () => {
  const [open, setOpen] = useState(false);
  const { coin, watchlist } = useSelector((store) => store);
  const dispatch = useDispatch();
  const { id } = useParams();
  const symbol = coin.coinDetails?.id === id ? coin.coinDetails.symbol : null; // the details are this coin's
  const live = useLivePrice(symbol); // the chart's market: its live price and 24 h change

  const handleClose = () => {
    setOpen(false);
  };

  useEffect(() => {
    dispatch(
      fetchCoinDetails({ coinId: id, jwt: localStorage.getItem("jwt") })
    );
    dispatch(getUserWatchlist(localStorage.getItem("jwt")));
  }, [id]);

  const handleAddToWatchlist = () => {
    dispatch(
      addItemToWatchlist({
        coinId: coin.coinDetails?.id,
        jwt: localStorage.getItem("jwt"),
      })
    );
  };

  return (
    <div className="p-5 mt-5">
      <div className="flex justify-between">
        <div className="flex gap-5 items-center">
          <div>
            <Avatar>
              <AvatarImage src={coin.coinDetails?.image.large}></AvatarImage>
            </Avatar>
          </div>
          <div>
            <div className="flex  items-center gap-2">
              <p>{coin.coinDetails?.symbol.toUpperCase()}</p>
              <DotIcon className="text-gray-400"></DotIcon>
              <p className="text-gray-400">{coin.coinDetails?.name}</p>
            </div>
            {live.market && live.price !== null ? (
              <div className="flex items-end gap-2">
                <p className="text-xl font-bold" title={`${live.market.symbol}, live`}>
                  ${formatPrice(live.price, live.market.pd)}
                </p>
                {live.change !== null && (
                  <p className={live.change >= 0 ? "text-green-600" : "text-red-600"}>
                    {live.change >= 0 ? "+" : ""}
                    {live.change.toFixed(2)}% <span className="text-gray-400 text-sm">24h</span>
                  </p>
                )}
              </div>
            ) : (
            <div className="flex  items-end gap-2">
              <p className="text-xl font-bold">
                ${coin.coinDetails?.market_data.current_price.usd}
              </p>
              <p className="text-red-600">
                <span>
                  {coin.coinDetails?.market_data.market_cap_change_24h}
                </span>
                <span>
                  (
                  {
                    coin.coinDetails?.market_data
                      .market_cap_change_percentage_24h
                  }
                  %)
                </span>
              </p>
            </div>
            )}
          </div>
        </div>
        <div className="flex items-center gap-4">
          <Button onClick={handleAddToWatchlist}>
            {existInWatchlist(watchlist.items, coin.coinDetails) ? (
              <BookmarkFilledIcon className="h-6 w-6"></BookmarkFilledIcon>
            ) : (
              <BookmarkIcon className="h-6 w-6"></BookmarkIcon>
            )}
          </Button>

          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
              <Button onClick={() => setOpen(true)} size="lg">
                Trade
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>How much do you want to spend?</DialogTitle>
              </DialogHeader>
              <TradingForm handleClose={handleClose} />
            </DialogContent>
          </Dialog>
        </div>
      </div>
      <div className="mt-14">
        <CoinChart coinId={id} symbol={symbol} />
      </div>
    </div>
  );
};

export default StockDetails;
