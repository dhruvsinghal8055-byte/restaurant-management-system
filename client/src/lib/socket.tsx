import { createContext, useContext, useEffect, useRef, useState, useCallback } from "react";
import { io, Socket } from "socket.io-client";
import { useAuth } from "./auth";
import { queryClient } from "./queryClient";

interface OrderNotification {
  orderId: string;
  orderNumber: number;
  displayNumber: number;
  tableLabel?: string;
  source: "qr" | "pos";
  itemCount?: number;
}

interface SocketContextType {
  socket: Socket | null;
  isConnected: boolean;
  lastOrderNotification: OrderNotification | null;
  clearNotification: () => void;
}

const SocketContext = createContext<SocketContextType>({
  socket: null,
  isConnected: false,
  lastOrderNotification: null,
  clearNotification: () => {},
});

export function SocketProvider({ children }: { children: React.ReactNode }) {
  const { accessToken, user } = useAuth();
  const socketRef = useRef<Socket | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [lastOrderNotification, setLastOrderNotification] = useState<OrderNotification | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearNotification = useCallback(() => {
    setLastOrderNotification(null);
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!accessToken || !user?.restaurantId) return;

    const socketUrl = import.meta.env.VITE_SOCKET_URL as string | undefined;
    const isVercelHost =
      typeof window !== "undefined" && window.location.hostname.endsWith(".vercel.app");
    if (isVercelHost && !socketUrl) {
      return;
    }

    const socket = io(socketUrl || window.location.origin, {
      auth: { token: accessToken },
      transports: ["websocket", "polling"],
    });

    socketRef.current = socket;

    const invalidateOrderQueries = () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "orders"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "tables"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "stats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "waiter"] });
    };

    socket.on("connect", () => {
      setIsConnected(true);
      socket.emit("join-tenant", user.restaurantId);
      socket.emit("join-kitchen", user.restaurantId);
      invalidateOrderQueries();
    });

    socket.on("disconnect", () => {
      setIsConnected(false);
    });

    const handleNewOrderNotification = (data: OrderNotification) => {
      if (timerRef.current) clearTimeout(timerRef.current);
      setLastOrderNotification(data);
      timerRef.current = setTimeout(() => {
        setLastOrderNotification(null);
        timerRef.current = null;
      }, 3000);
      invalidateOrderQueries();
    };

    socket.on("order:new", handleNewOrderNotification);
    socket.on("order:created", handleNewOrderNotification);

    socket.on("order:status-changed", invalidateOrderQueries);
    socket.on("order:item-updated", invalidateOrderQueries);
    socket.on("order:priority-changed", invalidateOrderQueries);

    socket.on("table:assigned", () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "tables"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "waiter"] });
    });

    socket.on("table:updated", () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "tables"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "waiter"] });
    });

    socket.on("service-request:created", () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "service-requests"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "waiter"] });
    });

    socket.on("service-request:updated", () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "service-requests"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "waiter"] });
    });

    socket.on("reservation:updated", () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "reservations"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "tables"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "waiter"] });
    });

    socket.on("waitlist:updated", () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "waitlist"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "tables"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", user.restaurantId, "waiter"] });
    });

    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      socket.disconnect();
      socketRef.current = null;
    };
  }, [accessToken, user?.restaurantId]);

  return (
    <SocketContext.Provider value={{
      socket: socketRef.current,
      isConnected,
      lastOrderNotification,
      clearNotification,
    }}>
      {children}
    </SocketContext.Provider>
  );
}

export function useSocket() {
  return useContext(SocketContext);
}
