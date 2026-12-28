import type { OnlineUser } from "../types";
import { getUserColor } from "../utils/colors";

type OnlineUsersProps = {
  users: OnlineUser[];
  currentUserId: string;
};

export default function OnlineUsers({ users, currentUserId }: OnlineUsersProps) {
  return (
    <aside className="online-users" aria-label="Online users">
      <h3>Online ({users.length})</h3>

      {users.length === 0 ? (
        <p className="online-empty">No users online</p>
      ) : (
        <ul>
          {users.map((entry) => {
            const userId = typeof entry === "string" ? entry : entry.userId;
            const label =
              typeof entry === "string"
                ? entry
                : entry.username || entry.userId;
            const color = getUserColor(label);
            const isMe = userId === currentUserId;
            return (
              <li key={userId}>
                <span
                  className="online-indicator"
                  style={{
                    backgroundColor: color,
                    boxShadow: `0 0 6px ${color}99`,
                  }}
                />
                <span>
                  @{label}
                  {isMe ? " (you)" : ""}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
