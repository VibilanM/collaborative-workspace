import type { OnlineUser } from "../types";
import { getUserColor } from "../utils/colors";

type OnlineUsersProps = {
  users: OnlineUser[];
  currentUserId: string;
  currentUsername: string;
};

export default function OnlineUsers({
  users,
  currentUserId,
  currentUsername,
}: OnlineUsersProps) {
  return (
    <aside className="online-users" aria-label="Online users">
      <h3>Online ({users.length})</h3>

      {users.length === 0 ? (
        <p className="online-empty">No users online</p>
      ) : (
        <ul>
          {users.map((entry) => {
            const userId = typeof entry === "string" ? entry : entry.userId;
            const isMe = userId === currentUserId;
            const rawUsername =
              typeof entry === "string" ? entry : entry.username;
            const label =
              isMe && (!rawUsername || rawUsername === userId)
                ? currentUsername
                : rawUsername || userId;
            const color = getUserColor(label);
            return (
              <li key={userId} title={`@${label}`}>
                <span
                  className="online-indicator"
                  style={{
                    backgroundColor: color,
                    boxShadow: `0 0 6px ${color}99`,
                  }}
                />
                <span className="online-username">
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
