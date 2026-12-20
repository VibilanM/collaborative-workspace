import { getUserColor } from "../utils/colors";

type OnlineUsersProps = {
  users: string[];
};

export default function OnlineUsers({ users }: OnlineUsersProps) {
  return (
    <aside className="online-users" aria-label="Online users">
      <h3>Online ({users.length})</h3>

      {users.length === 0 ? (
        <p className="online-empty">No users online</p>
      ) : (
        <ul>
          {users.map((userId) => {
            const color = getUserColor(userId);
            return (
              <li key={userId}>
                <span
                  className="online-indicator"
                  style={{
                    backgroundColor: color,
                    boxShadow: `0 0 6px ${color}99`,
                  }}
                />
                <span>{userId}</span>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
